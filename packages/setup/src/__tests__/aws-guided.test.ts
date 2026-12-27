import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../i18n/index.js';
import {
  runAwsInit,
  DEFAULT_WEB_ADAPTER_LAYER_VERSION,
  resolveWebAdapterLayerVersion,
  type AwsInitOptions,
} from '../cli/commands/aws-guided.js';
import type {
  GuidedEngine,
  GuidedEngineCall,
  GuidedEngineResult,
} from '../cli/commands/aws-guided-engine.js';
import { createGuidedIo, type GuidedIo } from '../cli/commands/aws-guided-io.js';

const spawnSpy = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (...args: unknown[]) => spawnSpy(...args),
}));

const TOKEN = 'SECRETSETUPTOKEN0123456789abcdefghijklmnopqrstu';
const MFA_CODE = '482915';
const MFA_CODE_2 = '730164';
const MFA_CODES = [
  MFA_CODE,
  MFA_CODE_2,
  '915372',
  '264081',
  '508237',
  '871650',
  '346029',
  '697403',
  '120875',
  '059318',
];
const SETUP_URL = `https://console.example.com/setup/complete?token=${TOKEN}`;
const PEM = '-----BEGIN CERTIFICATE-----\nTUlJQ2Zha2U=\n-----END CERTIFICATE-----\n';
const MFA_SERIAL = 'arn:aws:iam::123456789012:mfa/alice';
const ROLE = 'arn:aws:iam::123456789012:role/Admin';
const USER = 'arn:aws:iam::123456789012:user/alice';
const OPERATOR = new Set([
  'run',
  'signing-keys',
  'issue-admin',
  'admin-status',
  'close-admin',
  'finalize',
]);
const MUTATING = ['configure', 'run', 'signing-keys', 'issue-admin', 'close-admin', 'finalize'];

class PromptCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'ExitPromptError';
  }
}

interface Steps {
  configured: boolean;
  run: string;
  console: string;
  signingKeys: boolean;
  issueAdmin: boolean;
  enrolled: boolean;
  closed: boolean;
  finalized: string;
  tenant: string;
}

interface Setup {
  principal?: string;
  /** answers.json of an environment that is not configured yet. */
  savedAnswers?: Record<string, unknown>;
  dns?: 'route53' | 'manual';
  steps?: Partial<Steps>;
  /** Results returned (in order) for a subcommand before its normal behaviour. */
  scripted?: Record<string, (GuidedEngineResult | 'normal')[]>;
  /** Answers by English prompt text; an array is consumed in order. */
  answers?: Record<string, unknown>;
  enrolmentChecksBefore?: number;
  /** The writes the saved phase-two plan has (status reports it); absent: an older engine. */
  savedWrites?: string;
  /** The engine reports `writes` in status after finalize (default true). */
  reportsWrites?: boolean;
  /** The write set configure saved in the guided record (status reports `requestedWrites`). */
  requestedWrites?: string;
  /** What derive adds when it is given --console-host (absent: an older engine). */
  dnsInfo?: Record<string, unknown>;
  /** Runs inside the CA download (tests abort here). */
  onFetch?: () => void;
  progressOnRun?: { stage: string; status: string }[];
  /** Certificates stay pending for this many domain-status checks. */
  pendingChecks?: number;
}

function harness(root: string, setup: Setup = {}) {
  const steps: Steps = {
    configured: false,
    run: 'absent',
    console: 'absent',
    signingKeys: false,
    issueAdmin: false,
    enrolled: false,
    closed: false,
    finalized: 'absent',
    tenant: 'absent',
    ...setup.steps,
  };
  const principal = setup.principal ?? ROLE;
  const dns = setup.dns ?? 'route53';
  const calls: { sub: string; args: string[] }[] = [];
  const output: string[] = [];
  const spinnerTexts: string[] = [];
  const asked: string[] = [];
  const confirmDefaults: Record<string, boolean | undefined> = {};
  const files: string[] = [];
  let answersContent = '';
  let enrolmentChecks = 0;
  let pendingChecks = setup.pendingChecks ?? 0;
  let clock = 1_800_000_000_000;
  const scripted = { ...setup.scripted };
  const answers: Record<string, unknown> = {
    'Environment name': 'prod',
    'AWS CLI profile': 'admin',
    'Use this account': 'use',
    'MFA device serial': MFA_SERIAL,
    'Console host name': 'console.example.com',
    'Issuer host name': 'console.example.com',
    'Login screen host name': 'console.example.com',
    'Database engine': 'postgresql',
    'Database size': 'db.t4g.small',
    'E-mail address of the first administrator': 'admin@example.com',
    'Create these resources now': true,
    'MFA code': [...MFA_CODES],
    'Continue from here': 'continue',
    'What now?': 'new',
    'Register the passkey in the browser': 'check',
    ...setup.answers,
  };
  const answerFor = (message: string): unknown => {
    for (const [key, value] of Object.entries(answers)) {
      if (!message.includes(key)) continue;
      if (Array.isArray(value)) return value.length > 1 ? value.shift() : value[0];
      return value;
    }
    throw new Error(`unexpected prompt: ${message}`);
  };

  const saved: { writes?: string; requested?: string } = {
    ...(setup.savedWrites ? { writes: setup.savedWrites } : {}),
    ...(setup.requestedWrites ? { requested: setup.requestedWrites } : {}),
  };
  const ok = (value: Record<string, unknown>): GuidedEngineResult => ({ ok: true, value });
  const blocked = (code: string): GuidedEngineResult => ({ ok: false, code });
  const needsCode = (sub: string, args: string[]) =>
    principal === USER && OPERATOR.has(sub) && !args.includes('--mfa-code');

  const normal = async (
    sub: string,
    args: string[],
    call: GuidedEngineCall
  ): Promise<GuidedEngineResult> => {
    if (needsCode(sub, args)) return blocked('aws_setup_operator_mfa_required');
    switch (sub) {
      case 'status':
        return steps.configured
          ? ok({
              status: 'status',
              name: 'prod',
              ...(saved.writes ? { writes: saved.writes } : {}),
              ...(saved.requested ? { requestedWrites: saved.requested } : {}),
              steps: {
                configure: true,
                run: steps.run,
                domain: dns,
                console: steps.console,
                signingKeys: steps.signingKeys,
                issueAdmin: steps.issueAdmin,
                enrolled: steps.enrolled,
                closed: steps.closed,
                finalized: steps.finalized,
                tenant: steps.tenant,
              },
            })
          : blocked('aws_setup_guided_not_configured');
      case 'derive':
        return ok({
          status: 'derived',
          accountId: '123456789012',
          region: args.includes('--region') ? args[args.indexOf('--region') + 1] : 'ap-northeast-1',
          bootstrapPrincipalArn: principal,
          ...(args.includes('--console-host') ? setup.dnsInfo : {}),
        });
      case 'configure':
        answersContent = await readFile(args[1] as string, 'utf8');
        if (args.includes('--writes')) saved.requested = args[args.indexOf('--writes') + 1];
        steps.configured = true;
        return ok({ status: 'configured' });
      case 'domain': {
        const manualRecords = [
          {
            purpose: 'certificate-validation',
            name: '_abc.console.example.com',
            type: 'CNAME',
            value: '_def.acm-validations.aws',
          },
          ...(steps.console === 'complete' || steps.console === 'inProgress'
            ? [
                {
                  purpose: 'console-host',
                  name: 'console.example.com',
                  type: 'CNAME',
                  value: 'dxyz.cloudfront.net',
                },
              ]
            : []),
        ];
        return ok({
          status: dns,
          host: 'console.example.com',
          certificates: { regional: 'PENDING_VALIDATION', global: 'PENDING_VALIDATION' },
          records: dns === 'manual' ? manualRecords : [],
        });
      }
      case 'domain-status': {
        const issued = pendingChecks-- <= 0;
        const status = issued ? 'ISSUED' : 'PENDING_VALIDATION';
        return ok({ status: 'domain-status', certificates: { regional: status, global: status } });
      }
      case 'run':
        // The sign-in side: the run without --through, after the administrator.
        if (!args.includes('--through')) {
          for (const event of [
            { stage: 'tenant-bootstrap', status: 'running' },
            { stage: 'tenant-ready', status: 'complete' },
          ])
            call.onProgress?.(event);
          steps.tenant = 'complete';
          return ok({ status: 'complete', stage: 'tenant-ready', name: 'prod' });
        }
        expect(args[args.indexOf('--through') + 1]).toBe('console-ready');
        steps.console = 'inProgress';
        for (const event of setup.progressOnRun ?? [
          { stage: 'bootstrap', status: 'running' },
          { stage: 'workload', status: 'running' },
          { stage: 'console-ready', status: 'running' },
        ])
          call.onProgress?.(event);
        steps.run = 'complete';
        steps.console = 'complete';
        return ok({ status: 'complete', stage: 'complete', name: 'prod' });
      case 'signing-keys':
        steps.signingKeys = true;
        return ok({ status: 'signing-keys-initialized' });
      case 'issue-admin':
        steps.issueAdmin = true;
        return ok({
          status: 'issued',
          adminUserId: 'adm_1',
          email: 'admin@example.com',
          expiresAt: clock + 3_600_000,
          setupUrl: SETUP_URL,
        });
      case 'admin-status': {
        enrolmentChecks += 1;
        if (enrolmentChecks > (setup.enrolmentChecksBefore ?? 1)) steps.enrolled = true;
        return ok({
          status: 'admin-status',
          enrolled: steps.enrolled,
          pendingToken: !steps.enrolled,
          pendingExpiresAt: steps.enrolled ? null : clock + 3_600_000,
        });
      }
      case 'close-admin':
        steps.closed = true;
        steps.enrolled = true;
        return ok({ status: 'closed', revokedTokens: 1 });
      case 'finalize':
        steps.finalized = 'complete';
        if (setup.reportsWrites !== false) saved.writes = args[args.indexOf('--writes') + 1];
        return ok({ status: 'finalized' });
      default:
        throw new Error(`unexpected subcommand ${sub}`);
    }
  };

  const engine: GuidedEngine = {
    async run(sub, args, call = {}) {
      calls.push({ sub, args: [...args] });
      const next = scripted[sub]?.shift();
      if (next && next !== 'normal') return next;
      return normal(sub, args, call);
    },
  };

  const io: GuidedIo = {
    log: (line) => void output.push(line),
    spinner(text) {
      spinnerTexts.push(text);
      let current = text;
      return {
        get text() {
          return current;
        },
        set text(value: string) {
          current = value;
          spinnerTexts.push(value);
        },
        start: () => undefined,
        stop: () => undefined,
        succeed: (message) => void spinnerTexts.push(message ?? current),
        fail: (message) => void spinnerTexts.push(message ?? current),
      };
    },
    prompts: {
      input: async ({ message, validate }) => {
        asked.push(message);
        const value = answerFor(message) as string;
        if (validate) expect(validate(value), message).toBe(true);
        return value;
      },
      password: async ({ message, validate }) => {
        asked.push(message);
        const value = answerFor(message) as string;
        if (validate) expect(validate(value), message).toBe(true);
        return value;
      },
      select: async ({ message }) => {
        asked.push(message);
        const value = answerFor(message);
        if (value === 'throw') throw new PromptCancelled();
        return value as never;
      },
      confirm: async ({ message, default: defaultValue }) => {
        asked.push(message);
        confirmDefaults[message] = defaultValue;
        return answerFor(message) as boolean;
      },
    },
    build: async (step) => {
      calls.push({ sub: `build:${step.command}`, args: step.args });
      return { ok: true, output: '' };
    },
    async writeAnswers(value) {
      const path = join(root, `answers-${files.length}.json`);
      files.push(path);
      await writeFile(path, JSON.stringify(value), { mode: 0o600 });
      return { path, cleanup: () => rm(path, { force: true }) };
    },
    readEnvironmentFile: async (_root, _name, file) =>
      steps.configured
        ? file === 'answers.json'
          ? {
              name: 'prod',
              region: 'ap-northeast-1',
              consoleOrigin: 'https://console.example.com',
              database: 'postgresql',
              webAdapterLayerVersion: 25,
              caBundlePath: '/tmp/ca.pem',
            }
          : {
              target: { accountId: '123456789012', region: 'ap-northeast-1' },
              stacks: {
                foundation: { name: 'prod-foundation' },
                console: { name: 'prod-console' },
              },
            }
        : file === 'answers.json'
          ? setup.savedAnswers
          : undefined,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };

  const fetches: string[] = [];
  const execute = (options: AwsInitOptions = {}, controller?: AbortController) =>
    runAwsInit(
      { name: 'prod', initialized: true, source: root, writes: 'administration', ...options },
      {
        engine,
        io,
        signal: (controller ?? new AbortController()).signal,
        fetchCaBundle: async (url) => {
          fetches.push(url);
          setup.onFetch?.();
          return { status: 200, body: Buffer.from(PEM) };
        },
      }
    );

  return {
    fetches,
    steps,
    calls,
    output,
    spinnerTexts,
    asked,
    confirmDefaults,
    execute,
    answersContent: () => answersContent,
    subs: () => calls.map((call) => call.sub),
    text: () => output.join('\n'),
    everything: () =>
      JSON.stringify({ calls, output, spinnerTexts, asked, answers: answersContent }),
  };
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe('aws init', () => {
  let root: string;

  beforeAll(async () => {
    await initI18n('en');
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-aws-guided-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('runs the whole sequence with automatic DNS and shows the setup URL exactly once', async () => {
    const h = harness(root);
    expect(await h.execute()).toBe(0);

    expect(h.subs()).toEqual([
      'status',
      'derive',
      'derive',
      'build:pnpm',
      'build:pnpm',
      'configure',
      'status',
      'domain',
      'run',
      'signing-keys',
      'issue-admin',
      'admin-status',
      'admin-status',
      'close-admin',
      'finalize',
      'status',
      // The sign-in side last: the rest of the run, after the administrator.
      'run',
    ]);
    const runs = h.calls.filter((call) => call.sub === 'run').map((call) => call.args);
    expect(runs).toEqual([
      ['--name', 'prod', '--through', 'console-ready'],
      ['--name', 'prod'],
    ]);
    // The build commands are the ones the engine's own package script uses.
    expect(
      h.calls.filter((call) => call.sub.startsWith('build:')).map((call) => call.args)
    ).toEqual([
      ['-w', 'exec', 'turbo', 'run', 'build', '--filter=@authrim/ar-runtime-aws^...'],
      ['--filter', '@authrim/ar-admin-console', 'run', 'build:node'],
    ]);
    const configure = h.calls.find((call) => call.sub === 'configure');
    expect(configure?.args[0]).toBe('--answers');
    expect(JSON.parse(h.answersContent())).toEqual({
      name: 'prod',
      region: 'ap-northeast-1',
      bootstrapProfile: 'admin',
      consoleOrigin: 'https://console.example.com',
      issuerOrigin: 'https://console.example.com',
      loginUiOrigin: 'https://console.example.com',
      webAdapterLayerVersion: DEFAULT_WEB_ADAPTER_LAYER_VERSION,
      database: 'postgresql',
      databaseClass: 'db.t4g.small',
      caBundlePath: join(root, '.authrim/aws/prod/rds-ca.pem'),
    });
    // The host choice is said to be permanent before the confirmation that creates anything.
    const said = h.text();
    expect(said).toContain('The host choice is permanent for this environment');
    expect(said).toContain('A disaster-recovery twin of this environment must use the same hosts');
    expect(said.indexOf('The host choice is permanent')).toBeLessThan(
      said.indexOf('Certificates and DNS records are created automatically')
    );
    expect(h.spinnerTexts).toContain('The sign-in side is ready.');
    expect(h.fetches).toEqual([
      'https://truststore.pki.rds.amazonaws.com/ap-northeast-1/ap-northeast-1-bundle.pem',
    ]);
    expect(h.text()).toContain('Web Adapter layer version: 30');
    expect(h.text()).toMatch(/SHA-256 [0-9a-f]{64}/u);
    expect(h.text()).toContain('First administrator: admin@example.com');
    expect(h.calls.find((call) => call.sub === 'finalize')?.args).toEqual([
      '--name',
      'prod',
      '--writes',
      'administration',
    ]);
    expect(h.calls.find((call) => call.sub === 'issue-admin')?.args).toEqual([
      '--name',
      'prod',
      '--email',
      'admin@example.com',
    ]);
    // The progress lines become translated phase names on the spinner.
    expect(h.spinnerTexts).toContain('Creating the setup roles...');
    expect(h.spinnerTexts).toContain('Creating the API...');
    expect(h.text()).toContain('Certificates and DNS records are created automatically');
    expect(h.text()).toContain('Setup complete');
    expect(h.text()).toContain('https://console.example.com');
    expect(h.text()).toContain('pnpm run setup aws init --name prod');

    // The token is on the terminal once, in the box, and nowhere else the command touches.
    expect(count(h.text(), TOKEN)).toBe(1);
    expect(count(h.everything(), TOKEN)).toBe(1);
    expect(h.confirmDefaults['Create these resources now?']).toBe(false);
    const leftovers = await readdir(root);
    for (const name of leftovers.filter((entry) => entry.endsWith('.json')))
      expect(await readFile(join(root, name), 'utf8')).not.toContain(TOKEN);
    expect(await readFile(join(root, '.authrim/aws/prod/rds-ca.pem'), 'utf8')).not.toContain(TOKEN);
  });

  it('asks for the database size only for RDS PostgreSQL', async () => {
    const rds = harness(root, { answers: { 'Database size': 'db.t4g.medium' } });
    expect(await rds.execute()).toBe(0);
    expect(JSON.parse(rds.answersContent())).toMatchObject({ databaseClass: 'db.t4g.medium' });
    expect(rds.text()).toContain('db.t4g.medium (26 requests at once');

    const aurora = harness(root, { answers: { 'Database engine': 'aurora-postgresql' } });
    expect(await aurora.execute()).toBe(0);
    expect(aurora.asked.some((message) => message.includes('Database size'))).toBe(false);
    expect(JSON.parse(aurora.answersContent())).not.toHaveProperty('databaseClass');
  });

  it('asks no size for an environment saved without one, and sends none', async () => {
    const h = harness(root, { savedAnswers: { database: 'postgresql' } });
    expect(await h.execute()).toBe(0);
    expect(h.asked.some((message) => message.includes('Database size'))).toBe(false);
    expect(JSON.parse(h.answersContent())).not.toHaveProperty('databaseClass');
  });

  it('prints the records to create in manual DNS mode and polls until the certificates are issued', async () => {
    const h = harness(root, {
      dns: 'manual',
      pendingChecks: 2,
      progressOnRun: [{ stage: 'console-dns', status: 'waiting' }],
    });
    expect(await h.execute()).toBe(0);
    const text = h.text();
    expect(text).toContain('No Route 53 zone for console.example.com');
    expect(text).toMatch(/_abc\.console\.example\.com\s+CNAME\s+_def\.acm-validations\.aws/u);
    expect(h.subs().filter((sub) => sub === 'domain-status')).toHaveLength(3);
    expect(h.subs().indexOf('run')).toBeGreaterThan(h.subs().lastIndexOf('domain-status'));
    // Once the distribution exists, the host's own record is shown while run waits for DNS.
    expect(text).toContain('Create this record so that console.example.com reaches it');
    expect(text).toMatch(/console\.example\.com\s+CNAME\s+dxyz\.cloudfront\.net/u);
  });

  it('asks for the issuer and login screen hosts, sends them to derive and writes both origins', async () => {
    const h = harness(root, {
      answers: {
        'Issuer host name': 'Auth.Example.com',
        'Login screen host name': 'login.example.com',
      },
    });
    expect(await h.execute()).toBe(0);
    const issuer = h.asked.findIndex((message) => message.startsWith('Issuer host name'));
    const login = h.asked.findIndex((message) => message.startsWith('Login screen host name'));
    const consoleHost = h.asked.findIndex((message) => message.startsWith('Console host name'));
    expect(consoleHost).toBeGreaterThanOrEqual(0);
    expect(issuer).toBeGreaterThan(consoleHost);
    expect(login).toBeGreaterThan(issuer);
    const derive = h.calls.filter((call) => call.sub === 'derive').at(-1);
    expect(derive?.args.slice(-6)).toEqual([
      '--console-host',
      'console.example.com',
      '--issuer-host',
      'auth.example.com',
      '--login-host',
      'login.example.com',
    ]);
    expect(JSON.parse(h.answersContent())).toMatchObject({
      consoleOrigin: 'https://console.example.com',
      issuerOrigin: 'https://auth.example.com',
      loginUiOrigin: 'https://login.example.com',
    });
    expect(h.text()).toContain('Issuer: https://auth.example.com');
    expect(h.text()).toContain('Login screen: https://login.example.com');
  });

  it('takes the hosts from --issuer-host and --login-host without asking', async () => {
    const h = harness(root);
    expect(
      await h.execute({ issuerHost: 'auth.example.com', loginHost: 'login.example.com' })
    ).toBe(0);
    expect(h.asked.some((message) => message.startsWith('Issuer host name'))).toBe(false);
    expect(h.asked.some((message) => message.startsWith('Login screen host name'))).toBe(false);
    expect(JSON.parse(h.answersContent())).toMatchObject({
      issuerOrigin: 'https://auth.example.com',
      loginUiOrigin: 'https://login.example.com',
    });
  });

  it('takes the login screen on the console host with the issuer elsewhere', async () => {
    const h = harness(root);
    expect(
      await h.execute({ issuerHost: 'auth.example.com', loginHost: 'console.example.com' })
    ).toBe(0);
    const derive = h.calls.findLast(
      (call) => call.sub === 'derive' && call.args.includes('--console-host')
    );
    expect(derive?.args.slice(-4)).toEqual([
      '--issuer-host',
      'auth.example.com',
      '--login-host',
      'console.example.com',
    ]);
    expect(JSON.parse(h.answersContent())).toMatchObject({
      consoleOrigin: 'https://console.example.com',
      issuerOrigin: 'https://auth.example.com',
      loginUiOrigin: 'https://console.example.com',
    });
    expect(h.text()).toContain('Issuer: https://auth.example.com');
    expect(h.text()).toContain('Login screen: https://console.example.com');
  });

  it('refuses a malformed host, before anything is written', async () => {
    const malformed = harness(root);
    expect(await malformed.execute({ issuerHost: 'https://auth.example.com' })).toBe(2);
    expect(malformed.text()).toContain('Enter a host name such as console.example.com.');
    expect(malformed.subs().filter((sub) => MUTATING.includes(sub))).toEqual([]);
  });

  it('prints the records of every manual host, and says the later login host gets its address later', async () => {
    const pending = { global: 'PENDING_VALIDATION' };
    const domain = (distributions: boolean) => ({
      ok: true as const,
      value: {
        status: 'manual',
        host: 'console.example.com',
        certificates: { regional: 'PENDING_VALIDATION', global: 'PENDING_VALIDATION' },
        records: [],
        hosts: [
          {
            host: 'console.example.com',
            roles: ['admin', 'issuer'],
            mode: 'manual',
            certificates: pending,
            records: [
              { name: '_a.console.example.com', type: 'CNAME', value: '_a.acm-validations.aws' },
              ...(distributions
                ? [{ name: 'console.example.com', type: 'CNAME', value: 'd1.cloudfront.net' }]
                : []),
            ],
          },
          {
            host: 'login.example.com',
            roles: ['login'],
            mode: 'manual',
            certificates: pending,
            records: [
              { name: '_c.login.example.com', type: 'CNAME', value: '_c.acm-validations.aws' },
              ...(distributions
                ? [{ name: 'login.example.com', type: 'CNAME', value: 'd3.cloudfront.net' }]
                : []),
            ],
          },
        ],
      },
    });
    const h = harness(root, {
      dns: 'manual',
      answers: { 'Login screen host name': 'login.example.com' },
      scripted: { domain: [domain(false), domain(true)] },
      progressOnRun: [
        { stage: 'console-dns', status: 'running' },
        { stage: 'hosts-dns', status: 'waiting' },
      ],
    });
    expect(await h.execute()).toBe(0);
    const text = h.text();
    expect(text).toContain('No Route 53 zone for console.example.com, login.example.com');
    expect(text).toMatch(/_a\.console\.example\.com\s+CNAME\s+_a\.acm-validations\.aws/u);
    expect(text).toMatch(/_c\.login\.example\.com\s+CNAME\s+_c\.acm-validations\.aws/u);
    // The address records once the distributions exist: every host's, the login host's included.
    expect(text).toContain('Create these records so that each host reaches its distribution');
    expect(text).toMatch(/console\.example\.com\s+CNAME\s+d1\.cloudfront\.net/u);
    expect(text).toMatch(/login\.example\.com\s+CNAME\s+d3\.cloudfront\.net/u);
  });

  it('creates nothing at all when the final confirmation is declined', async () => {
    const h = harness(root, { answers: { 'Create these resources now': false } });
    expect(await h.execute()).toBe(0);
    expect(h.subs()).toEqual(['status', 'derive', 'derive']);
    expect(h.subs().filter((sub) => MUTATING.includes(sub))).toEqual([]);
    expect(h.text()).toContain('Nothing was created');
    expect(h.text()).toContain('What will be created');
    expect(h.text()).toContain('decided in the next step');
    expect(h.steps.configured).toBe(false);
  });

  it('honours --ca-bundle and does not download', async () => {
    const ca = join(root, 'mine.pem');
    await writeFile(ca, PEM);
    const h = harness(root);
    expect(await h.execute({ caBundle: ca, webAdapterLayerVersion: '31' })).toBe(0);
    expect(h.fetches).toEqual([]);
    const answers = JSON.parse(h.answersContent()) as Record<string, unknown>;
    expect(answers.caBundlePath).toBe(ca);
    expect(answers.webAdapterLayerVersion).toBe(31);
  });

  it('refuses a --ca-bundle that is not an existing absolute file', async () => {
    const h = harness(root);
    expect(await h.execute({ caBundle: 'relative.pem' })).toBe(2);
    expect(h.text()).toContain('existing file');
    expect(h.subs()).toEqual(['status', 'derive']);
  });

  describe('resume', () => {
    it('after configure: asks for the confirmation, builds and runs without asking the questions again', async () => {
      const h = harness(root, { steps: { configured: true } });
      expect(await h.execute()).toBe(0);
      expect(h.subs()).not.toContain('derive');
      expect(h.subs()).not.toContain('configure');
      expect(h.asked).toContain('Continue from here');
      expect(h.asked).toContain('Create these resources now?');
      expect(h.subs()).toContain('run');
      expect(h.text()).toContain('Environment "prod" already has saved progress.');
    });

    it('after a blocked run: continues the run without a new confirmation or build', async () => {
      const h = harness(root, { steps: { configured: true, run: 'blocked', console: 'absent' } });
      expect(await h.execute()).toBe(0);
      expect(h.asked).not.toContain('Create these resources now?');
      expect(h.subs().filter((sub) => sub.startsWith('build:'))).toEqual([]);
      expect(h.subs()).toContain('run');
    });

    it('after the link was issued: does not issue again unless asked, and waits for the passkey', async () => {
      const h = harness(root, {
        steps: {
          configured: true,
          run: 'complete',
          console: 'complete',
          signingKeys: true,
          issueAdmin: true,
        },
        answers: { 'What now?': 'wait' },
      });
      expect(await h.execute()).toBe(0);
      expect(h.subs()).not.toContain('issue-admin');
      // Only the sign-in side's run, after the administrator steps.
      expect(h.calls.filter((call) => call.sub === 'run').map((call) => call.args)).toEqual([
        ['--name', 'prod'],
      ]);
      expect(h.subs().at(-1)).toBe('run');
      expect(h.subs()).not.toContain('signing-keys');
      expect(h.text()).toContain('cannot be shown again');
      expect(h.subs()).toContain('close-admin');
      expect(h.subs()).toContain('finalize');
      expect(count(h.everything(), TOKEN)).toBe(0);
    });

    it('after the link was issued: a new link can be issued, which shows the new URL once', async () => {
      const h = harness(root, {
        steps: {
          configured: true,
          run: 'complete',
          console: 'complete',
          signingKeys: true,
          issueAdmin: true,
        },
        answers: { 'What now?': 'new' },
      });
      await h.execute();
      expect(h.subs().filter((sub) => sub === 'issue-admin')).toHaveLength(1);
      expect(count(h.text(), TOKEN)).toBe(1);
    });

    it('after enrolment: only closes the setup link and finalizes', async () => {
      const h = harness(root, {
        steps: {
          configured: true,
          run: 'complete',
          console: 'complete',
          signingKeys: true,
          issueAdmin: true,
          enrolled: true,
        },
      });
      expect(await h.execute({ writes: 'settings' })).toBe(0);
      expect(h.subs().filter((sub) => !['status'].includes(sub))).toEqual([
        'close-admin',
        'finalize',
        'run',
      ]);
      expect(h.calls.find((call) => call.sub === 'finalize')?.args).toContain('settings');
    });

    it('when everything is done: only shows the final box', async () => {
      const h = harness(root, {
        steps: {
          configured: true,
          run: 'complete',
          console: 'complete',
          signingKeys: true,
          issueAdmin: true,
          enrolled: true,
          closed: true,
          finalized: 'complete',
          tenant: 'complete',
        },
      });
      expect(await h.execute()).toBe(0);
      expect(h.subs()).toEqual(['status']);
      expect(h.text()).toContain('Setup complete');
    });

    it('after the administrator steps: only prepares the sign-in side, and says where it stands', async () => {
      const h = harness(root, {
        steps: {
          configured: true,
          run: 'complete',
          console: 'complete',
          signingKeys: true,
          issueAdmin: true,
          enrolled: true,
          closed: true,
          finalized: 'complete',
          tenant: 'blocked',
        },
      });
      expect(await h.execute()).toBe(0);
      expect(h.asked).toContain('Continue from here');
      expect(h.text()).toMatch(/Sign-in side ready: .*stopped/u);
      expect(h.calls.filter((call) => call.sub !== 'status')).toEqual([
        { sub: 'run', args: ['--name', 'prod'] },
      ]);
      expect(h.spinnerTexts).toContain('Preparing the sign-in side...');
      expect(h.text()).toContain('Setup complete');
    });

    it('lets the user decline to continue', async () => {
      const h = harness(root, {
        steps: { configured: true },
        answers: { 'Continue from here': 'stop' },
      });
      expect(await h.execute()).toBe(0);
      expect(h.subs()).toEqual(['status']);
      expect(h.text()).toContain('pnpm run setup aws init --name prod');
    });
  });

  describe('MFA code', () => {
    it('is never asked for a role principal', async () => {
      const h = harness(root);
      await h.execute();
      expect(h.asked.some((message) => message.includes('MFA'))).toBe(false);
      expect(h.everything()).not.toContain('--mfa-code');
    });

    it('is asked only when the engine needs it, goes to that one invocation and is kept nowhere', async () => {
      const h = harness(root, { principal: USER });
      expect(await h.execute()).toBe(0);
      // The serial was asked up front (the principal is an IAM user); codes only on demand.
      expect(h.asked.filter((message) => message.startsWith('MFA device serial'))).toHaveLength(1);
      const mfaCalls = h.calls.filter((call) => call.args.includes('--mfa-code'));
      expect(mfaCalls.length).toBeGreaterThan(0);
      for (const call of mfaCalls) {
        expect(OPERATOR.has(call.sub)).toBe(true);
        expect(call.args.slice(-4, -2)).toEqual(['--mfa-serial', MFA_SERIAL]);
      }
      // Every engine call that carried a code was preceded by one that asked for it.
      const codes = mfaCalls.map((call) => call.args.at(-1));
      expect(new Set(codes).size).toBe(codes.length);
      for (const call of h.calls.filter((item) =>
        ['status', 'derive', 'configure', 'domain'].includes(item.sub)
      ))
        expect(call.args).not.toContain('--mfa-code');
      expect(h.asked.filter((message) => message.startsWith('MFA code'))).toHaveLength(
        mfaCalls.length
      );
      // Not on the terminal, not on the spinner, not in the answers file.
      for (const code of codes) {
        expect(h.text()).not.toContain(code as string);
        expect(h.spinnerTexts.join('\n')).not.toContain(code as string);
        expect(h.answersContent()).not.toContain(code as string);
      }
      // The passkey check is the user's call for an IAM user (each check needs a new code).
      expect(h.asked).toContain(
        'Register the passkey in the browser. Each check needs a new MFA code.'
      );
    });

    it('does not put a wrong or stale code into any message when the call is refused', async () => {
      const h = harness(root, {
        principal: USER,
        scripted: { run: ['normal', { ok: false, code: 'aws_setup_access_denied' }] },
      });
      expect(await h.execute()).toBe(2);
      expect(h.text()).toContain('AWS denied the request');
      expect(h.text()).not.toContain(MFA_CODE);
      expect(h.text()).not.toContain(MFA_CODE_2);
    });
  });

  describe('blocked codes', () => {
    const cases: [string, string][] = [
      ['aws_setup_access_denied', 'AWS denied the request'],
      ['aws_setup_guided_run_timeout', 'waited too long'],
      ['aws_setup_plan_inputs_changed', 'no longer matches'],
      ['aws_setup_guided_inputs_changed', 'no longer matches'],
      ['aws_setup_guided_console_build_missing', 'build:node'],
      ['aws_setup_guided_domain_record_conflict', 'different value already exists'],
      ['aws_setup_cli_missing', 'AWS CLI was not found'],
      ['aws_setup_guided_some_new_code', 'aws_setup_guided_some_new_code'],
    ];
    it.each(cases)('%s is explained and the same command resumes', async (code, fragment) => {
      const h = harness(root, { scripted: { run: [{ ok: false, code }] } });
      expect(await h.execute()).toBe(2);
      expect(h.text()).toContain(fragment);
      expect(h.text()).toContain(`code: ${code}`);
      expect(h.text()).toContain('pnpm run setup aws init --name prod');
      expect(h.subs()).not.toContain('signing-keys');
    });

    it('lists the public addresses that do not answer as declared', async () => {
      const h = harness(root, {
        scripted: {
          run: [
            {
              ok: false,
              code: 'aws_setup_guided_address_mismatch',
              addresses: [
                { url: 'https://id.example.com/login', expected: 'served', statusCode: 404 },
                { url: 'https://id.example.com/discover', expected: 'refused', statusCode: 200 },
              ],
            },
          ],
        },
      });
      expect(await h.execute()).toBe(2);
      expect(h.text()).toContain('do not answer as they should');
      expect(h.text()).toContain(
        'https://id.example.com/login: should be available, but answered 404'
      );
      expect(h.text()).toContain(
        'https://id.example.com/discover: should not be available (404), but answered 200'
      );
      expect(h.text()).toContain('code: aws_setup_guided_address_mismatch');
    });

    it.each([
      [0, 'https://id.example.com/authorize: was not ready yet, and gave no answer'],
      [503, 'https://id.example.com/authorize: was not ready yet, and still answered 503'],
    ])('names the address a run gave up waiting for (status %i)', async (statusCode, line) => {
      const url = 'https://id.example.com/authorize';
      const h = harness(root, {
        scripted: {
          run: [
            {
              ok: false,
              code: 'aws_setup_guided_run_timeout',
              addresses: [{ url, expected: 'served', statusCode, waiting: true }],
            },
          ],
        },
      });
      expect(await h.execute()).toBe(2);
      expect(h.text()).toContain('waited too long');
      expect(h.text()).toContain(line);
      expect(h.text()).toContain('code: aws_setup_guided_run_timeout');
    });

    it('a missing AWS sign-in can be fixed and the call repeated', async () => {
      const h = harness(root, {
        scripted: { run: [{ ok: false, code: 'aws_setup_login_required' }] },
        answers: { 'Sign in again': 'again' },
      });
      expect(await h.execute()).toBe(0);
      const consoleRuns = h.calls.filter(
        (call) => call.sub === 'run' && call.args.includes('--through')
      );
      expect(consoleRuns).toHaveLength(2);
      expect(h.text()).toContain('not signed in');
      expect(h.asked.some((message) => message.includes('aws login --profile admin'))).toBe(true);
    });

    it('a missing AWS sign-in stops cleanly when the user does nothing', async () => {
      const h = harness(root, {
        scripted: { run: [{ ok: false, code: 'aws_setup_login_required' }] },
        answers: { 'Sign in again': 'stop' },
      });
      expect(await h.execute()).toBe(2);
      expect(h.subs().filter((sub) => sub === 'run')).toHaveLength(1);
    });

    it('stops when the passkey link expires and the user does nothing', async () => {
      const h = harness(root, {
        scripted: {
          'admin-status': [
            {
              ok: true,
              value: {
                status: 'admin-status',
                enrolled: false,
                pendingToken: false,
                pendingExpiresAt: null,
              },
            },
          ],
        },
        answers: { 'What now?': 'stop' },
      });
      expect(await h.execute()).toBe(0);
      expect(h.text()).toContain('The link expired');
      expect(h.subs()).not.toContain('close-admin');
    });
  });

  describe('interruption', () => {
    it('Ctrl+C at a prompt exits cleanly with the resume hint and runs nothing more', async () => {
      const h = harness(root, { answers: { 'Use this account': 'throw' } });
      expect(await h.execute()).toBe(0);
      expect(h.text()).toContain('pnpm run setup aws init --name prod');
      expect(h.subs()).toEqual(['status', 'derive']);
    });

    it('a pre-aborted signal starts no engine subcommand at all', async () => {
      const controller = new AbortController();
      const h = harness(root);
      controller.abort();
      expect(await h.execute({}, controller)).toBe(130);
      expect(h.calls).toEqual([]);
      expect(h.fetches).toEqual([]);
      expect(h.text()).toContain('pnpm run setup aws init --name prod');
    });

    it('an abort during the CA download stops before configure', async () => {
      const controller = new AbortController();
      const h = harness(root, { onFetch: () => controller.abort() });
      expect(await h.execute({}, controller)).toBe(130);
      expect(h.subs()).toEqual(['status', 'derive']);
      expect(h.subs()).not.toContain('configure');
    });

    it('a forced engine stop is reported as a left lock, with the resume hint', async () => {
      const h = harness(root, {
        scripted: { run: [{ ok: false, code: 'aws_setup_guided_interrupted_forced' }] },
      });
      expect(await h.execute()).toBe(2);
      expect(h.text()).toContain('without releasing its lock');
      expect(h.text()).toContain('pnpm run setup aws init --name prod');
    });

    it('an interrupted engine call ends the command with the resume hint', async () => {
      const h = harness(root, {
        scripted: { run: [{ ok: false, code: 'interrupted' }] },
      });
      expect(await h.execute()).toBe(0);
      expect(h.text()).toContain('pnpm run setup aws init --name prod');
      expect(h.subs()).not.toContain('signing-keys');
    });
  });
});

describe('which Admin API writes are enabled', () => {
  let root: string;
  const done = {
    configured: true,
    run: 'complete',
    console: 'complete',
    signingKeys: true,
    issueAdmin: true,
    enrolled: true,
    closed: true,
    finalized: 'complete',
    tenant: 'complete',
  };
  beforeAll(async () => {
    await initI18n('en');
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-aws-writes-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('shows the saved value of a finalized environment on resume and in the final box', async () => {
    const h = harness(root, { steps: done, savedWrites: 'settings' });
    expect(await h.execute({ writes: undefined })).toBe(0);
    expect(h.subs()).toEqual(['status']);
    const text = h.text();
    expect(text).toContain('Admin API changes: settings only');
    expect(text).toContain('Changes: settings only');
    expect(text).not.toContain('has no effect');
  });

  it('says plainly that --writes has no effect on a finalized environment', async () => {
    const h = harness(root, { steps: done, savedWrites: 'administration' });
    expect(await h.execute({ writes: 'none' })).toBe(0);
    expect(h.subs()).toEqual(['status']);
    expect(h.text()).toContain(
      '--writes (none (read only)) has no effect: this environment is already finalized with settings and administrator management.'
    );
    expect(h.text()).toContain('Changes: settings and administrator management');
    expect(h.text()).not.toContain('Changes: none');
  });

  it('claims no value when an older engine does not report it', async () => {
    const h = harness(root, { steps: done });
    expect(await h.execute({ writes: 'none' })).toBe(0);
    expect(h.text()).not.toContain('Changes:');
    expect(h.text()).not.toContain('has no effect');
    expect(h.text()).toContain('Enabled now: sign in to the console with your passkey.');
  });

  it('reports what finalize actually used after a fresh finalize', async () => {
    const h = harness(root, { steps: { ...done, closed: false, finalized: 'absent' } });
    expect(await h.execute({ writes: 'settings' })).toBe(0);
    expect(h.text()).toContain('Changes: settings only');
  });

  it('finalizes a new environment with users when asked, and says so', async () => {
    const h = harness(root, { steps: { ...done, closed: false, finalized: 'absent' } });
    expect(await h.execute({ writes: 'users' })).toBe(0);
    expect(h.calls.find((call) => call.sub === 'finalize')?.args).toEqual([
      '--name',
      'prod',
      '--writes',
      'users',
    ]);
    expect(h.text()).toContain('and users (add, edit, suspend, lock, activate, delete)');
  });

  it('saves the --writes of a new environment at configure, and a resume without it keeps it', async () => {
    const h = harness(root);
    expect(await h.execute({ writes: 'clients' })).toBe(0);
    expect(h.calls.find((call) => call.sub === 'configure')?.args.slice(-2)).toEqual([
      '--writes',
      'clients',
    ]);
    const resumed = harness(root, {
      steps: { ...done, closed: false, finalized: 'absent' },
      requestedWrites: 'clients',
    });
    expect(await resumed.execute({ writes: undefined })).toBe(0);
    expect(resumed.calls.find((call) => call.sub === 'finalize')?.args).toEqual([
      '--name',
      'prod',
      '--writes',
      'clients',
    ]);
    // Without a saved choice (an environment configured before), the default is used.
    const older = harness(root, { steps: { ...done, closed: false, finalized: 'absent' } });
    expect(await older.execute({ writes: undefined })).toBe(0);
    expect(older.calls.find((call) => call.sub === 'finalize')?.args.at(-1)).toBe('tenants');
  });

  it('a finalize that already started keeps its writes', async () => {
    const h = harness(root, {
      steps: { ...done, finalized: 'inProgress' },
      savedWrites: 'administration',
    });
    await h.execute({ writes: 'settings' });
    expect(h.calls.find((call) => call.sub === 'finalize')?.args).toEqual([
      '--name',
      'prod',
      '--writes',
      'administration',
    ]);
    expect(h.text()).toContain('has no effect');
  });
});

describe('certificates and DNS in the summary', () => {
  let root: string;
  beforeAll(async () => {
    await initI18n('en');
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-aws-dns-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('names the Route 53 zone when the engine finds one, before anything is created', async () => {
    const h = harness(root, {
      dnsInfo: { dns: 'automatic', hostedZone: { id: 'Z123', name: 'example.com' } },
      answers: { 'Create these resources now': false },
    });
    await h.execute();
    expect(h.text()).toContain(
      'Certificates and DNS records are created automatically in the Route 53 zone example.com'
    );
    const derives = h.calls.filter((call) => call.sub === 'derive');
    expect(derives[0]?.args).not.toContain('--console-host');
    expect(derives[1]?.args).toEqual(
      expect.arrayContaining(['--console-host', 'console.example.com'])
    );
    expect(h.subs().filter((sub) => MUTATING.includes(sub))).toEqual([]);
  });

  it('says the user creates the records when the engine finds no zone', async () => {
    const h = harness(root, {
      dnsInfo: { dns: 'manual' },
      answers: { 'Create these resources now': false },
    });
    await h.execute();
    expect(h.text()).toContain(
      'you create the DNS records yourself; they are shown in the next step'
    );
  });

  it('keeps the "decided in the next step" text for an older engine', async () => {
    const h = harness(root, { answers: { 'Create these resources now': false } });
    await h.execute();
    expect(h.text()).toContain('decided in the next step');
  });
});

describe('the setup token and child processes', () => {
  it('never reaches the arguments of any child process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'authrim-aws-token-'));
    await initI18n('en');
    const spawned: string[][] = [];
    spawnSpy.mockImplementation(((...args: unknown[]) => {
      spawned.push([String(args[0]), ...((args[1] as string[]) ?? [])]);
      throw new Error('no child process expected');
    }) as never);
    try {
      const h = harness(root);
      expect(await h.execute()).toBe(0);
      expect(JSON.stringify(spawned)).not.toContain(TOKEN);
      expect(spawned).toEqual([]);
      expect(h.asked.some((message) => /browser/iu.test(message))).toBe(false);
    } finally {
      spawnSpy.mockReset();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('resolveWebAdapterLayerVersion', () => {
  it('defaults to the pinned version and accepts an override', () => {
    expect(DEFAULT_WEB_ADAPTER_LAYER_VERSION).toBe(30);
    expect(resolveWebAdapterLayerVersion({})).toBe(30);
    expect(resolveWebAdapterLayerVersion({ webAdapterLayerVersion: '25' })).toBe(25);
  });
  it.each(['0', 'x', '100000', '-1', '2.5'])('refuses %s', (value) => {
    expect(() => resolveWebAdapterLayerVersion({ webAdapterLayerVersion: value })).toThrow();
  });
});

describe('guided terminal helpers', () => {
  it('writes the answers file privately and removes it', async () => {
    const io = createGuidedIo();
    const file = await io.writeAnswers({ name: 'prod' });
    expect(((await stat(file.path)).mode & 0o777).toString(8)).toBe('600');
    await file.cleanup();
    await expect(stat(file.path)).rejects.toThrow();
  });
});

describe('Japanese texts', () => {
  it('translates phases, blocked codes and the decline choice', async () => {
    await initI18n('ja');
    const { phaseName, blockedMessage } = await import('../cli/commands/aws-guided-messages.js');
    expect(phaseName('workload')).toBe('APIを作成中');
    expect(phaseName('some-future-stage')).toBe('some-future-stage');
    expect(blockedMessage('aws_setup_login_required')).toContain('ログイン');
    expect(blockedMessage('aws_setup_x')).toContain('aws_setup_x');
    const { t } = await import('../i18n/index.js');
    expect(t('awsGuided.nothing')).toBe('何もしない');
    await initI18n('en');
  });
});

describe('aws init environment name', () => {
  it('uses the same rule as the engine, including the reserved stack suffixes', async () => {
    const engine = (await import(
      // @ts-expect-error plain script of another package, no types
      '../../../ar-runtime-aws/scripts/setup-execution-plan.mjs'
    )) as { ENVIRONMENT_NAME: RegExp };
    const source = readFileSync(new URL('../cli/commands/aws-guided.ts', import.meta.url), 'utf8');
    expect(source).toContain(engine.ENVIRONMENT_NAME.source);
  });
});
