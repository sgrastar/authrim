import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GuidedEngine,
  GuidedEngineCall,
  GuidedEngineResult,
} from '../cli/commands/aws-guided-engine.js';
import { createAwsGuidedApi, isAwsSetupPath } from '../web/aws-guided-api.js';
import {
  AwsGuidedWebRunner,
  LOG_LINES,
  redactLogLine,
  type AwsGuidedSnapshot,
} from '../web/aws-guided-runner.js';

const TOKEN = 'a'.repeat(64);
const ORIGIN = 'http://localhost:3456';
const SETUP_SECRET = 'SECRETSETUPTOKEN0123456789abcdefghijklmnopqrstu';
const SETUP_URL = `https://console.example.com/setup/complete?token=${SETUP_SECRET}`;
const PEM = '-----BEGIN CERTIFICATE-----\nTUlJQ2Zha2U=\n-----END CERTIFICATE-----\n';
const NEW = {
  name: 'prod',
  profile: 'admin',
  region: 'ap-northeast-1',
  host: 'console.example.com',
  database: 'postgresql',
  email: 'admin@example.com',
};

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

/** A fake engine: the contract of setup-guided.mjs as aws-guided.test.ts models it. */
function fakeEngine(
  root: string,
  setup: {
    steps?: Partial<Steps>;
    dns?: 'route53' | 'manual';
    scripted?: Record<
      string,
      (
        | GuidedEngineResult
        | 'normal'
        | 'gate'
        | ((call: GuidedEngineCall) => Promise<GuidedEngineResult>)
      )[]
    >;
    enrolmentChecksBefore?: number;
    pendingChecks?: number;
    /** More fields of the `status` answer (`stage`, `adminEmail`). */
    status?: Record<string, unknown>;
  } = {}
) {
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
  const dns = setup.dns ?? 'route53';
  const calls: { sub: string; args: string[] }[] = [];
  const interrupts: string[] = [];
  const scripted = { ...setup.scripted };
  let enrolmentChecks = 0;
  let pendingChecks = setup.pendingChecks ?? 0;
  let writes: string | undefined;
  /** The write set configure saved in the guided record (the engine's `requestedWrites`). */
  let requestedWrites: string | undefined;
  const ok = (value: Record<string, unknown>): GuidedEngineResult => ({ ok: true, value });
  const blocked = (code: string): GuidedEngineResult => ({ ok: false, code });
  const clock = { now: 1_800_000_000_000 };

  /** Waits like a long AWS request: the first interrupt is noted, the second forces. */
  const gate = (sub: string, call: GuidedEngineCall) =>
    new Promise<GuidedEngineResult>((resolveGate) => {
      let seen = 0;
      const unsubscribe = call.interrupts?.subscribe(() => {
        seen += 1;
        interrupts.push(sub);
        if (seen >= 2) {
          unsubscribe?.();
          resolveGate(blocked('aws_setup_guided_interrupted_forced'));
        }
      });
      gates.push(() => {
        unsubscribe?.();
        resolveGate(
          seen > 0 ? blocked('aws_setup_guided_interrupted') : ok({ status: 'complete' })
        );
      });
    });
  const gates: (() => void)[] = [];

  const normal = async (sub: string, args: string[], call: GuidedEngineCall) => {
    switch (sub) {
      case 'derive':
        return ok({
          status: 'derived',
          accountId: '123456789012',
          region: args.includes('--region') ? args[args.indexOf('--region') + 1] : 'us-east-1',
          bootstrapPrincipalArn: 'arn:aws:iam::123456789012:role/Admin',
          ...(args.includes('--console-host')
            ? dns === 'route53'
              ? { dns: 'automatic', hostedZone: { id: 'Z1', name: 'example.com' } }
              : { dns: 'manual' }
            : {}),
        });
      case 'status':
        return steps.configured
          ? ok({
              status: 'status',
              ...(writes ? { writes } : {}),
              ...(requestedWrites ? { requestedWrites } : {}),
              ...setup.status,
              steps: { ...steps, domain: dns },
            })
          : blocked('aws_setup_guided_not_configured');
      case 'configure': {
        const answers = JSON.parse(await readFile(args[1] as string, 'utf8'));
        await writeFile(join(root, 'saved-answers.json'), JSON.stringify(answers));
        if (args.includes('--writes')) requestedWrites = args[args.indexOf('--writes') + 1];
        steps.configured = true;
        return ok({ status: 'configured' });
      }
      case 'domain':
        return ok({
          status: dns,
          host: 'console.example.com',
          certificates: { regional: 'PENDING_VALIDATION', global: 'PENDING_VALIDATION' },
          records:
            dns === 'manual'
              ? [
                  { name: '_abc.console.example.com', type: 'CNAME', value: '_def.acm.aws' },
                  ...(steps.console === 'inProgress'
                    ? [{ name: 'console.example.com', type: 'CNAME', value: 'd.cloudfront.net' }]
                    : []),
                ]
              : [],
        });
      case 'domain-status': {
        const status = pendingChecks-- <= 0 ? 'ISSUED' : 'PENDING_VALIDATION';
        return ok({ status: 'domain-status', certificates: { regional: status, global: status } });
      }
      case 'run':
        // The sign-in side: the run without --through, after the administrator.
        if (!args.includes('--through')) {
          call.onProgress?.({ stage: 'tenant-bootstrap', status: 'running' });
          call.onProgress?.({ stage: 'tenant-ready', status: 'complete' });
          steps.tenant = 'complete';
          return ok({ status: 'complete' });
        }
        if (args[args.indexOf('--through') + 1] !== 'console-ready')
          throw new Error('run through an unexpected stage');
        steps.console = 'inProgress';
        call.onProgress?.({ stage: 'bootstrap', status: 'running' });
        call.onProgress?.({ stage: 'workload', status: 'running' });
        call.onProgress?.({ stage: 'console-dns', status: 'waiting' });
        // Not a valid stage line: never reaches the snapshot.
        call.onProgress?.({ stage: 'password=PRIVATE_SENTINEL', status: 'running' });
        await new Promise((done) => setTimeout(done, 5));
        steps.run = 'complete';
        steps.console = 'complete';
        return ok({ status: 'complete' });
      case 'signing-keys':
        steps.signingKeys = true;
        return ok({ status: 'signing-keys-initialized' });
      case 'issue-admin':
        steps.issueAdmin = true;
        return ok({
          status: 'issued',
          email: args[args.indexOf('--email') + 1],
          expiresAt: clock.now + 3_600_000,
          setupUrl: SETUP_URL,
        });
      case 'admin-status':
        enrolmentChecks += 1;
        if (steps.issueAdmin && enrolmentChecks > (setup.enrolmentChecksBefore ?? 1))
          steps.enrolled = true;
        return ok({
          status: 'admin-status',
          enrolled: steps.enrolled,
          pendingToken: steps.issueAdmin && !steps.enrolled,
          pendingExpiresAt: steps.enrolled ? null : clock.now + 3_600_000,
        });
      case 'close-admin':
        steps.closed = true;
        steps.enrolled = true;
        return ok({ status: 'closed' });
      case 'finalize':
        call.onProgress?.({ stage: 'complete', status: 'running' });
        steps.finalized = 'complete';
        writes = args[args.indexOf('--writes') + 1];
        return ok({ status: 'finalized' });
      default:
        throw new Error(`unexpected ${sub}`);
    }
  };

  const engine: GuidedEngine = {
    async run(sub, args, call = {}) {
      calls.push({ sub, args: [...args] });
      const next = scripted[sub]?.shift();
      if (next === 'gate') return gate(sub, call);
      if (typeof next === 'function') return next(call);
      if (next && next !== 'normal') return next;
      return normal(sub, args, call);
    },
  };
  return {
    engine,
    steps,
    calls,
    interrupts,
    clock,
    release: () => gates.shift()?.(),
    subs: () => calls.map((call) => call.sub),
  };
}

function setupRunner(
  root: string,
  fake: ReturnType<typeof fakeEngine>,
  saved: {
    answers?: Record<string, unknown>;
    profile?: string;
    /** answers.json of an environment that is not configured yet. */
    unconfigured?: Record<string, unknown>;
    resolveHost?: (host: string) => Promise<boolean>;
    buildLines?: string[];
  } = {}
) {
  return new AwsGuidedWebRunner({
    root,
    engine: fake.engine,
    fetchCaBundle: async () => ({ status: 200, body: Buffer.from(PEM) }),
    pollMs: { dns: 1, enrolment: 1, records: 1 },
    // The console host resolves on this computer unless a test says otherwise.
    resolveHost: saved.resolveHost ?? (async () => true),
    io: {
      build: vi.fn(async (_step, _root, _signal, control) => {
        for (const line of saved.buildLines ?? []) control?.onOutput?.(line);
        return { ok: true, output: `build output ${SETUP_SECRET}` };
      }),
      async writeAnswers(answers) {
        const path = join(root, 'answers-tmp.json');
        await writeFile(path, JSON.stringify(answers), { mode: 0o600 });
        return { path, cleanup: () => rm(path, { force: true }) };
      },
      readEnvironmentFile: async (_root, _name, file) =>
        fake.steps.configured
          ? file === 'answers.json'
            ? {
                name: 'prod',
                region: 'ap-northeast-1',
                bootstrapProfile: 'admin',
                consoleOrigin: 'https://console.example.com',
                issuerOrigin: 'https://console.example.com',
                loginUiOrigin: 'https://console.example.com',
                database: 'postgresql',
                webAdapterLayerVersion: 30,
                caBundlePath: join(root, '.authrim/aws/prod/rds-ca.pem'),
                ...saved.answers,
              }
            : {
                target: { accountId: '123456789012', region: 'ap-northeast-1' },
                identities: {
                  bootstrap: {
                    profile: saved.profile ?? 'admin',
                    principalArn: 'arn:aws:iam::123456789012:role/Admin',
                  },
                },
                stacks: {},
              }
          : file === 'answers.json'
            ? saved.unconfigured
            : undefined,
      sleep: async (ms) => {
        fake.clock.now += ms;
        await new Promise((done) => setTimeout(done, 0));
      },
      now: () => fake.clock.now,
    },
  });
}

function client(
  runner: AwsGuidedWebRunner | Parameters<typeof createAwsGuidedApi>[0]['runner'],
  logFailure?: (line: string) => void
) {
  const api = createAwsGuidedApi({ getToken: () => TOKEN, runner, logFailure });
  const bodies: string[] = [];
  const request = async (
    path: string,
    value: unknown = {},
    headers: Record<string, string> = {},
    method = 'POST'
  ) => {
    const response = await api.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': TOKEN,
        Origin: ORIGIN,
        ...headers,
      },
      ...(method === 'GET'
        ? {}
        : { body: typeof value === 'string' ? value : JSON.stringify(value) }),
    });
    const text = await response.clone().text();
    bodies.push(`${path} ${text}`);
    return response;
  };
  const json = async (path: string, value: unknown = {}) =>
    (await (await request(path, value)).json()) as Record<string, unknown>;
  /** The browser's order: the review pins what /start may build. */
  const start = async (input: typeof NEW & { writes?: string } = NEW) => {
    await request('/review', input);
    return request('/start', input);
  };
  const settle = async (until: (snapshot: AwsGuidedSnapshot) => boolean = () => true) => {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const snapshot = (await json('/snapshot')) as unknown as AwsGuidedSnapshot;
      if (snapshot.state !== 'running' && snapshot.state !== 'stopping' && until(snapshot))
        return snapshot;
      await new Promise((done) => setTimeout(done, 2));
    }
    throw new Error('the job did not end');
  };
  return { api, request, json, settle, bodies, start };
}

async function filesUnder(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(path)));
    else found.push(path);
  }
  return found;
}

describe('AWS web API boundary', () => {
  const fakeRunner = () => ({
    snapshot: vi.fn(() => ({}) as AwsGuidedSnapshot),
    derive: vi.fn(async () => ({}) as never),
    status: vi.fn(async () => ({}) as never),
    review: vi.fn(async () => ({}) as never),
    startNew: vi.fn(() => ({}) as AwsGuidedSnapshot),
    continueExisting: vi.fn(() => ({}) as AwsGuidedSnapshot),
    issueAdmin: vi.fn(async () => ({}) as never),
    waitAdmin: vi.fn(() => ({}) as AwsGuidedSnapshot),
    cancel: vi.fn(() => ({}) as AwsGuidedSnapshot),
  });

  it.each([
    ['missing token', { 'X-Session-Token': '' }, 401],
    ['wrong token of the same length', { 'X-Session-Token': 'b'.repeat(64) }, 401],
    ['non-ASCII token', { 'X-Session-Token': 'é'.repeat(32) }, 401],
    ['foreign origin', { Origin: 'https://foreign.example.test' }, 403],
    ['missing origin', { Origin: '' }, 403],
    ['other loopback port', { Origin: 'http://localhost:9999' }, 403],
  ])('refuses a %s before reaching the runner', async (_name, headers, expected) => {
    const runner = fakeRunner();
    const { request } = client(runner);
    const response = await request('/start', NEW, headers as Record<string, string>);
    expect(response.status).toBe(expected);
    expect(runner.startNew).not.toHaveBeenCalled();
  });

  it('accepts POST only, exact JSON bodies, and validates every value', async () => {
    const runner = fakeRunner();
    const { request, api } = client(runner);
    expect((await request('/snapshot', {}, {}, 'GET')).status).toBe(405);
    expect(
      (
        await api.request('http://remote.example.test/snapshot', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Session-Token': TOKEN,
            Origin: 'http://remote.example.test',
          },
          body: '{}',
        })
      ).status
    ).toBe(403);
    expect((await request('/start', '{')).status).toBe(400);
    expect((await request('/start', ' '.repeat(16385))).status).toBe(413);
    expect((await request('/start', NEW, { 'Content-Type': 'text/plain' })).status).toBe(400);
    // No secret-bearing or path-choosing field is accepted.
    for (const extra of ['mfaCode', 'mfaSerial', 'caBundle', 'source', 'writes', 'setupUrl'])
      expect((await request('/start', { ...NEW, [extra]: 'x' })).status, extra).toBe(400);
    for (const [field, value] of [
      ['profile', '--region'],
      ['name', 'prod-db'],
      ['region', 'tokyo'],
      ['host', 'https://console.example.com'],
      ['database', 'aurora-dsql'],
      ['email', 'nobody'],
    ]) {
      const response = await request('/start', { ...NEW, [field as string]: value });
      expect(response.status, field).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'aws_web_input_invalid', field });
    }
    expect(runner.startNew).not.toHaveBeenCalled();
    expect((await request('/start', NEW)).status).toBe(202);
    expect(runner.startNew).toHaveBeenCalledWith({ ...NEW, databaseClass: 'db.t4g.small' });
    const response = await request('/snapshot', {});
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('takes a database class for RDS PostgreSQL only, from the offered ones', async () => {
    const runner = fakeRunner();
    const { request } = client(runner);
    for (const body of [
      { ...NEW, databaseClass: 'db.r6g.large' },
      { ...NEW, database: 'aurora-postgresql', databaseClass: 'db.t4g.small' },
    ]) {
      const response = await request('/start', body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ field: 'databaseClass' });
    }
    expect((await request('/start', { ...NEW, databaseClass: 'db.t4g.large' })).status).toBe(202);
    expect(runner.startNew).toHaveBeenLastCalledWith({ ...NEW, databaseClass: 'db.t4g.large' });
  });

  it('takes the write set a new environment finishes with: clients or users only', async () => {
    const runner = fakeRunner();
    const { request } = client(runner);
    for (const writes of ['directory', 'none', 'USERS', 1]) {
      const response = await request('/start', { ...NEW, writes });
      expect(response.status, String(writes)).toBe(400);
      expect(await response.json()).toMatchObject({
        code: 'aws_web_input_invalid',
        field: 'writes',
      });
    }
    expect(runner.startNew).not.toHaveBeenCalled();
    expect((await request('/start', { ...NEW, writes: 'users' })).status).toBe(202);
    expect(runner.startNew).toHaveBeenCalledWith({
      ...NEW,
      databaseClass: 'db.t4g.small',
      writes: 'users',
    });
  });

  it('answers with stable codes only, never a thrown message', async () => {
    const runner = fakeRunner();
    runner.status.mockRejectedValueOnce(new Error('password=PRIVATE_SENTINEL'));
    const { request } = client(runner);
    const response = await request('/status', { name: 'prod' });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('PRIVATE_SENTINEL');
  });

  it('needs no Cloudflare session for the AWS routes', () => {
    expect(isAwsSetupPath('/api/aws/snapshot')).toBe(true);
    expect(isAwsSetupPath('/api/aws')).toBe(true);
    expect(isAwsSetupPath('/api/awsx')).toBe(false);
    expect(isAwsSetupPath('/api/deploy')).toBe(false);
  });

  it('lists valid deduplicated AWS CLI profiles and falls back cleanly on error', async () => {
    const fake = fakeEngine('/tmp');
    const runner = new AwsGuidedWebRunner({
      root: '/tmp',
      engine: fake.engine,
      listAwsProfiles: async () => [
        ' default ',
        'authrim-setup-bootstrap',
        'default',
        '',
        '--region',
        '<script>alert(1)</script>',
        'team@prod_1',
      ],
    });
    const { request, json } = client(runner);
    expect((await request('/profiles', {}, { 'X-Session-Token': '' })).status).toBe(401);
    expect((await request('/profiles', { extra: true })).status).toBe(400);
    expect((await request('/profiles', {}, {}, 'GET')).status).toBe(405);
    expect(await json('/profiles')).toEqual({
      profiles: ['default', 'authrim-setup-bootstrap', 'team@prod_1'],
    });

    const failing = new AwsGuidedWebRunner({
      root: '/tmp',
      engine: fake.engine,
      listAwsProfiles: async () => {
        throw new Error('spawn aws ENOENT secret=PRIVATE');
      },
    });
    const failClient = client(failing);
    const res = await failClient.request('/profiles');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ profiles: [] });

    failing.shutdown();
    expect((await failClient.request('/profiles')).status).toBe(503);
  });
});

describe('AWS web runner with a fake engine', () => {
  let root: string;
  let logs: ReturnType<typeof vi.spyOn>[];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-aws-web-'));
    logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined)
    );
  });
  afterEach(async () => {
    for (const spy of logs) spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  });
  const logged = () => JSON.stringify(logs.map((spy) => spy.mock.calls));

  it('finishes a new environment with an explicit clients write set when reviewed and started with it', async () => {
    const fake = fakeEngine(root);
    const { json, request, settle } = client(setupRunner(root, fake));
    const CLIENTS = { ...NEW, writes: 'clients' };
    await json('/derive', { profile: 'admin', region: 'ap-northeast-1', host: NEW.host });
    const review = await json('/review', CLIENTS);
    expect(JSON.stringify(review)).toContain(
      '{"label":"awsWeb.summary.writes","valueKey":"awsGuided.final.writes.clients"}'
    );
    // Started with another write set than the review showed: a new review first.
    const other = await request('/start', NEW);
    expect(await other.json()).toMatchObject({ code: 'aws_web_review_required' });
    expect((await request('/start', CLIENTS)).status).toBe(202);
    expect(await settle()).toMatchObject({ phase: 'awaiting-admin' });
    expect(fake.calls.find((call) => call.sub === 'configure')?.args.slice(-2)).toEqual([
      '--writes',
      'clients',
    ]);
    // The wizard restarts before the passkey: a new runner knows nothing of the choice but what
    // the engine saved; its resume summary and its finalize both take it.
    const restarted = client(setupRunner(root, fake));
    await restarted.request('/issue-admin', { name: 'prod', email: NEW.email });
    const done = await restarted.settle((snapshot) => snapshot.phase === 'complete');
    expect(done).toMatchObject({ state: 'done', phase: 'complete', writes: 'clients' });
    expect(fake.calls.find((call) => call.sub === 'finalize')?.args).toEqual([
      '--name',
      'prod',
      '--writes',
      'clients',
    ]);
  });

  it('builds a new environment in the terminal order and shows the link only once', async () => {
    const fake = fakeEngine(root);
    const { json, request, settle, bodies } = client(setupRunner(root, fake));

    expect(await json('/derive', { profile: 'admin' })).toMatchObject({
      status: 'derived',
      accountId: '123456789012',
      principal: 'arn:aws:iam::123456789012:role/Admin',
    });
    expect(await json('/status', { name: 'prod' })).toEqual({
      status: 'status',
      configured: false,
    });
    expect(
      await json('/derive', { profile: 'admin', region: 'ap-northeast-1', host: NEW.host })
    ).toMatchObject({ dns: 'route53', zone: 'example.com' });
    const review = await json('/review', NEW);
    expect(JSON.stringify(review)).toContain('awsWeb.summary.dns.automatic');
    expect(JSON.stringify(review)).toMatch(
      /"label":"awsWeb\.summary\.caDigest","value":"[0-9a-f]{64}"/u
    );
    // Nothing in AWS is created before the confirmation.
    expect(fake.subs().filter((sub) => !['derive', 'status'].includes(sub))).toEqual([]);

    expect((await request('/start', NEW)).status).toBe(202);
    const built = await settle();
    expect(built).toMatchObject({ state: 'done', phase: 'awaiting-admin', configured: true });
    expect(built.stages.map((item) => item.stage)).toEqual([
      'bootstrap',
      'workload',
      'console-dns',
    ]);
    expect(JSON.parse(await readFile(join(root, 'saved-answers.json'), 'utf8'))).toEqual({
      name: 'prod',
      region: 'ap-northeast-1',
      bootstrapProfile: 'admin',
      consoleOrigin: 'https://console.example.com',
      issuerOrigin: 'https://console.example.com',
      loginUiOrigin: 'https://console.example.com',
      webAdapterLayerVersion: 30,
      database: 'postgresql',
      databaseClass: 'db.t4g.small',
      caBundlePath: join(root, '.authrim/aws/prod/rds-ca.pem'),
    });

    const issued = await request('/issue-admin', { name: 'prod', email: NEW.email });
    expect(issued.status).toBe(200);
    expect(issued.headers.get('Cache-Control')).toBe('no-store');
    expect(await issued.json()).toEqual({
      setupUrl: SETUP_URL,
      expiresAt: expect.any(Number),
    });
    const done = await settle((snapshot) => snapshot.phase === 'complete');
    expect(done).toMatchObject({
      state: 'done',
      phase: 'complete',
      writes: 'tenants',
      consoleUrl: 'https://console.example.com',
      statePath: join(root, '.authrim', 'aws', 'prod'),
    });
    expect(fake.subs()).toEqual([
      'derive',
      'status',
      'derive',
      'derive',
      'status',
      'configure',
      'status',
      'domain',
      'run',
      'signing-keys',
      'issue-admin',
      'status',
      'admin-status',
      'admin-status',
      'close-admin',
      'finalize',
      'status',
      // The sign-in side last: the rest of the run, after the administrator.
      'run',
    ]);
    expect(fake.calls.filter((call) => call.sub === 'run').map((call) => call.args)).toEqual([
      ['--name', 'prod', '--through', 'console-ready'],
      ['--name', 'prod'],
    ]);
    expect(done.tenant).toBe('complete');
    expect(done.stages.map((item) => item.stage)).toEqual([
      'complete',
      'tenant-bootstrap',
      'tenant-ready',
    ]);
    expect(fake.calls.find((call) => call.sub === 'finalize')?.args).toEqual([
      '--name',
      'prod',
      '--writes',
      'tenants',
    ]);

    // The setup URL: in the one /issue-admin response, nowhere else.
    expect(bodies.filter((body) => body.includes(SETUP_SECRET))).toHaveLength(1);
    expect(bodies.find((body) => body.includes(SETUP_SECRET))).toMatch(/^\/issue-admin /u);
    expect(logged()).not.toContain(SETUP_SECRET);
    for (const file of await filesUnder(root))
      expect(await readFile(file, 'utf8'), file).not.toContain(SETUP_SECRET);
    expect(JSON.stringify(bodies)).not.toContain('PRIVATE_SENTINEL');
    expect(JSON.stringify(bodies)).not.toContain('build output');
    // The answers file passed to configure is gone; the CA bundle is private.
    expect((await filesUnder(root)).some((file) => file.endsWith('answers-tmp.json'))).toBe(false);
    expect(
      ((await stat(join(root, '.authrim/aws/prod/rds-ca.pem'))).mode & 0o777).toString(8)
    ).toBe('600');
  });

  it('shows the manual DNS records and waits for the certificates like the terminal', async () => {
    const fake = fakeEngine(root, { dns: 'manual', pendingChecks: 2 });
    const { start, settle } = client(setupRunner(root, fake));
    expect((await start()).status).toBe(202);
    const built = await settle();
    expect(built).toMatchObject({ state: 'done', phase: 'awaiting-admin', dnsMode: 'manual' });
    expect(built.records).toEqual([
      { name: '_abc.console.example.com', type: 'CNAME', value: '_def.acm.aws' },
    ]);
    expect(built.hostRecords).toEqual([
      { name: 'console.example.com', type: 'CNAME', value: 'd.cloudfront.net' },
    ]);
    expect(fake.subs().filter((sub) => sub === 'domain-status')).toHaveLength(3);
    expect(fake.subs().indexOf('run')).toBeGreaterThan(fake.subs().lastIndexOf('domain-status'));
  });

  it('runs one job at a time: a second job or a short call answers 409', async () => {
    const fake = fakeEngine(root, { scripted: { run: ['gate'] } });
    const { start, request, settle } = client(setupRunner(root, fake));
    expect((await start()).status).toBe(202);
    await vi.waitFor(() => expect(fake.subs()).toContain('run'));
    for (const [path, value] of [
      ['/start', NEW],
      ['/continue', { name: 'prod' }],
      ['/derive', { profile: 'admin' }],
      ['/status', { name: 'prod' }],
      ['/issue-admin', { name: 'prod', email: NEW.email }],
    ] as const) {
      const response = await request(path, value);
      expect(response.status, path).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'aws_web_operation_running' });
    }
    fake.release();
    expect(await settle()).toMatchObject({ state: 'done' });
    expect((await request('/cancel', {})).status).toBe(409);
  });

  it('cancel is one interrupt; a second cancel forces, as Ctrl+C twice does', async () => {
    const fake = fakeEngine(root, { scripted: { run: ['gate', 'gate'] } });
    const { start, json, request, settle } = client(setupRunner(root, fake));
    await start();
    await vi.waitFor(() => expect(fake.subs()).toContain('run'));
    expect(await json('/cancel')).toMatchObject({ state: 'stopping', cancelRequests: 1 });
    expect(fake.interrupts).toEqual(['run']);
    // The engine finishes its request and stops cleanly.
    fake.release();
    expect(await settle()).toMatchObject({ state: 'cancelled', phase: 'run' });
    expect(fake.subs()).not.toContain('signing-keys');

    await request('/continue', { name: 'prod', confirmed: true });
    await vi.waitFor(() => expect(fake.subs().filter((sub) => sub === 'run')).toHaveLength(2));
    await json('/cancel');
    expect(await json('/cancel')).toMatchObject({ cancelRequests: 2 });
    expect(fake.interrupts).toEqual(['run', 'run', 'run']);
    expect(await settle()).toMatchObject({
      state: 'blocked',
      code: 'aws_setup_guided_interrupted_forced',
      group: 'staleLock',
    });
  });

  it('a server restart resumes from the engine status through "continue"', async () => {
    const fake = fakeEngine(root, {
      steps: { configured: true, run: 'blocked', console: 'absent' },
    });
    // A fresh runner (the server process restarted): nothing in memory.
    const { json, request, settle } = client(setupRunner(root, fake));
    expect(await json('/snapshot')).toMatchObject({ state: 'idle' });
    expect(await json('/status', { name: 'prod' })).toMatchObject({
      configured: true,
      progress: { run: 'blocked', signingKeys: false },
    });
    expect((await request('/continue', { name: 'prod' })).status).toBe(202);
    expect(await settle()).toMatchObject({ state: 'done', phase: 'awaiting-admin' });
    expect(fake.subs()).not.toContain('configure');
    expect(fake.subs()).toContain('run');
  });

  it('after configure only, continuing needs the confirmation of the saved summary', async () => {
    const fake = fakeEngine(root, { steps: { configured: true } });
    const { json, request, settle } = client(setupRunner(root, fake));
    await request('/continue', { name: 'prod' });
    expect(await settle()).toMatchObject({
      state: 'blocked',
      code: 'aws_web_confirmation_required',
    });
    expect(fake.subs()).toEqual(['status']);
    const status = await json('/status', { name: 'prod' });
    expect(JSON.stringify(status.summary)).toContain('awsWeb.summary.account');
    await request('/continue', { name: 'prod', confirmed: true });
    expect(await settle()).toMatchObject({ state: 'done', phase: 'awaiting-admin' });
  });

  it('the saved summary shows the write set saved at configure, the default without one', async () => {
    const row = (writes: string) =>
      `{"label":"awsWeb.summary.writes","valueKey":"awsGuided.final.writes.${writes}"}`;
    const saved = fakeEngine(root, {
      steps: { configured: true },
      status: { requestedWrites: 'clients' },
    });
    const status = await client(setupRunner(root, saved)).json('/status', { name: 'prod' });
    expect(JSON.stringify(status.summary)).toContain(row('clients'));
    const older = fakeEngine(root, { steps: { configured: true } });
    const before = await client(setupRunner(root, older)).json('/status', { name: 'prod' });
    expect(JSON.stringify(before.summary)).toContain(row('tenants'));
  });

  it('a started environment saved with another write set than the review is refused', async () => {
    const fake = fakeEngine(root, {
      steps: { configured: true },
      status: { requestedWrites: 'clients' },
    });
    const { start, settle } = client(setupRunner(root, fake));
    await start({ ...NEW, writes: 'users' });
    expect(await settle()).toMatchObject({ state: 'blocked', code: 'aws_web_environment_differs' });
  });

  it('a finalize already started with another write set than the one saved at configure wins', async () => {
    // configure saved users; a terminal finalize --writes clients stopped part way (plan-2).
    const status = { requestedWrites: 'users', writes: 'clients' };
    const fake = fakeEngine(root, { steps: { configured: true }, status });
    const shown = await client(setupRunner(root, fake)).json('/status', { name: 'prod' });
    expect(JSON.stringify(shown.summary)).toContain('"valueKey":"awsGuided.final.writes.clients"');
    const { start, settle } = client(setupRunner(root, fake));
    await start(NEW);
    expect(await settle()).toMatchObject({ state: 'blocked', code: 'aws_web_environment_differs' });
    expect(fake.subs()).not.toContain('finalize');
  });

  it('a new environment refuses a name saved with other inputs', async () => {
    const fake = fakeEngine(root, { steps: { configured: true } });
    const { start, settle } = client(setupRunner(root, fake));
    await start({ ...NEW, host: 'other.example.com' });
    expect(await settle()).toMatchObject({ state: 'blocked', code: 'aws_web_environment_differs' });
    expect(fake.subs().filter((sub) => sub !== 'derive')).toEqual(['status']);
  });

  it('shows and configures an environment saved without a database class without one', async () => {
    const fake = fakeEngine(root);
    const { json, request, settle } = client(
      setupRunner(root, fake, { unconfigured: { database: 'postgresql' } })
    );
    const reviewed = await json('/review', NEW);
    expect(JSON.stringify(reviewed.summary)).not.toContain('awsWeb.summary.capacity');
    expect((await request('/start', NEW)).status).toBe(202);
    await settle();
    expect(JSON.parse(await readFile(join(root, 'saved-answers.json'), 'utf8'))).not.toHaveProperty(
      'databaseClass'
    );
  });

  // Finding 2: what /start builds is what the review showed, in the reviewed account.
  it('/start builds only the last review, and configure is pinned to its account', async () => {
    const fake = fakeEngine(root);
    const { json, request, settle } = client(setupRunner(root, fake));
    let response = await request('/start', NEW);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'aws_web_review_required' });
    await json('/review', NEW);
    response = await request('/start', { ...NEW, database: 'aurora-postgresql' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'aws_web_review_required' });
    expect(fake.subs()).not.toContain('configure');
    expect((await request('/start', NEW)).status).toBe(202);
    await settle();
    const configure = fake.calls.find((call) => call.sub === 'configure');
    expect(configure?.args.slice(2)).toEqual([
      '--expected-account',
      '123456789012',
      '--expected-principal',
      'arn:aws:iam::123456789012:role/Admin',
    ]);
    // A review that ends blocked leaves nothing to build.
    const other = fakeEngine(root, {
      scripted: { derive: [{ ok: false, code: 'aws_setup_login_required' }] },
    });
    const second = client(setupRunner(root, other));
    await second.json('/review', NEW);
    expect((await second.request('/start', NEW)).status).toBe(409);
  });

  it('a changed account at configure stops the build with its own message', async () => {
    const fake = fakeEngine(root, {
      scripted: {
        configure: [{ ok: false, code: 'aws_setup_guided_expected_account_mismatch' }],
      },
    });
    const { start, settle } = client(setupRunner(root, fake));
    await start();
    const stopped = await settle();
    expect(stopped).toMatchObject({
      state: 'blocked',
      phase: 'configure',
      code: 'aws_setup_guided_expected_account_mismatch',
      group: 'accountChanged',
    });
    expect(stopped.configured).not.toBe(true);
    expect(fake.subs()).not.toContain('domain');
  });

  // Finding 6: an interrupt right after configure saved the environment.
  it('a retry of /start after configure saved the environment goes on with it', async () => {
    const fake = fakeEngine(root, { scripted: { status: ['normal', 'gate'] } });
    const { start, json, settle } = client(setupRunner(root, fake));
    await start();
    await vi.waitFor(() => expect(fake.subs().filter((sub) => sub === 'status')).toHaveLength(2));
    expect(await json('/snapshot')).toMatchObject({ configured: true });
    await json('/cancel');
    fake.release();
    expect(await settle()).toMatchObject({ state: 'cancelled', configured: true });
    // The browser's Retry sends /start again: the saved environment holds the reviewed inputs.
    await start();
    expect(await settle()).toMatchObject({ state: 'done', phase: 'awaiting-admin' });
    expect(fake.subs().filter((sub) => sub === 'configure')).toHaveLength(1);
    expect(fake.subs()).toContain('run');
  });

  // Finding 3: once shutdown starts, nothing new starts.
  it('refuses every new activity once the server shuts down', async () => {
    const fake = fakeEngine(root);
    const runner = setupRunner(root, fake);
    const { json, request } = client(runner);
    await json('/review', NEW);
    expect(runner.shutdown()).toBe(false);
    for (const [path, value] of [
      ['/start', NEW],
      ['/continue', { name: 'prod' }],
      ['/derive', { profile: 'admin' }],
      ['/status', { name: 'prod' }],
      ['/issue-admin', { name: 'prod', email: NEW.email }],
      ['/wait-admin', { name: 'prod' }],
    ] as const) {
      const response = await request(path, value);
      expect(response.status, path).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'aws_web_shutting_down' });
    }
    expect(runner.busy()).toBe(false);
    expect(fake.subs().filter((sub) => sub !== 'derive')).toEqual([]);
    // The snapshot stays readable.
    expect((await request('/snapshot', {})).status).toBe(200);
  });

  it.each(['aws_setup_login_required', 'aws_setup_operator_mfa_required'])(
    '%s asks for a terminal sign-in; Retry repeats the step',
    async (code) => {
      const fake = fakeEngine(root, { scripted: { run: [{ ok: false, code }] } });
      const { start, request, settle } = client(setupRunner(root, fake));
      await start();
      expect(await settle()).toMatchObject({
        state: 'blocked',
        code,
        signInRequired: true,
        configured: true,
      });
      await request('/continue', { name: 'prod', confirmed: true });
      expect(await settle()).toMatchObject({ state: 'done', phase: 'awaiting-admin' });
      expect(fake.subs().filter((sub) => sub === 'run')).toHaveLength(2);
      expect(fake.calls.some((call) => call.args.includes('--mfa-code'))).toBe(false);
      // A short call reports the same without an error status.
      const derived = fakeEngine(root, { scripted: { derive: [{ ok: false, code }] } });
      const other = client(setupRunner(root, derived));
      expect(await other.json('/derive', { profile: 'admin' })).toEqual({
        status: 'blocked',
        code,
        group: code === 'aws_setup_login_required' ? 'login' : 'mfa',
        signInRequired: true,
      });
    }
  );

  it('surfaces engine codes and failures without any process output', async () => {
    const fake = fakeEngine(root, {
      scripted: { run: [{ ok: false, code: 'aws_setup_access_denied' }] },
    });
    const { start, settle, bodies } = client(setupRunner(root, fake));
    await start();
    expect(await settle()).toMatchObject({
      state: 'blocked',
      code: 'aws_setup_access_denied',
      group: 'access',
      signInRequired: false,
    });
    const crashing: GuidedEngine = {
      run: async () => {
        throw new Error('stderr: password=PRIVATE_SENTINEL');
      },
    };
    const other = client(new AwsGuidedWebRunner({ root, engine: crashing }));
    await other.request('/continue', { name: 'prod' });
    expect(await other.settle()).toMatchObject({
      state: 'failed',
      code: 'aws_web_operation_failed',
    });
    expect(JSON.stringify([...bodies, ...other.bodies])).not.toContain('PRIVATE_SENTINEL');
  });

  it('a failed build names the step only', async () => {
    const fake = fakeEngine(root);
    const runner = setupRunner(root, fake);
    const build = runner['io'].build as unknown as ReturnType<typeof vi.fn>;
    build.mockResolvedValueOnce({ ok: true, output: '' });
    build.mockResolvedValueOnce({ ok: false, output: `failed ${SETUP_SECRET}` });
    const { start, settle, bodies } = client(runner);
    await start();
    expect(await settle()).toMatchObject({
      state: 'failed',
      code: 'aws_web_build_failed_console',
      phase: 'build-console',
    });
    expect(fake.subs()).not.toContain('configure');
    expect(JSON.stringify(bodies)).not.toContain(SETUP_SECRET);
  });

  it('after a reload a link issued earlier is reported without its address', async () => {
    const fake = fakeEngine(root, {
      steps: {
        configured: true,
        run: 'complete',
        console: 'complete',
        signingKeys: true,
        issueAdmin: true,
      },
      enrolmentChecksBefore: 3,
    });
    const { request, settle, bodies } = client(setupRunner(root, fake));
    await request('/continue', { name: 'prod' });
    const waiting = await settle();
    expect(waiting).toMatchObject({
      state: 'done',
      phase: 'awaiting-admin',
      linkIssuedEarlier: true,
    });
    expect(typeof waiting.linkExpiresAt).toBe('number');
    expect(fake.subs()).not.toContain('issue-admin');
    // "Keep waiting for it": the passkey arrives, then the link is closed and access enabled.
    await request('/wait-admin', { name: 'prod' });
    expect(await settle((snapshot) => snapshot.phase === 'complete')).toMatchObject({
      state: 'done',
      enrolled: true,
    });
    expect(fake.subs()).not.toContain('issue-admin');
    expect(JSON.stringify(bodies)).not.toContain(SETUP_SECRET);
  });

  it('stops waiting when the link ends before a passkey is registered', async () => {
    const fake = fakeEngine(root, {
      steps: { configured: true, run: 'complete', console: 'complete', signingKeys: true },
      scripted: {
        'admin-status': [
          { ok: true, value: { enrolled: false, pendingToken: false, pendingExpiresAt: null } },
        ],
      },
    });
    const { json, settle } = client(setupRunner(root, fake));
    const issued = await json('/issue-admin', { name: 'prod', email: NEW.email });
    expect(issued.setupUrl).toBe(SETUP_URL);
    const ended = await settle();
    expect(ended).toMatchObject({ state: 'done', phase: 'link-ended' });
    expect(JSON.stringify(ended)).not.toContain(SETUP_SECRET);
    expect(fake.subs()).not.toContain('close-admin');
  });

  it('the shutdown path interrupts the job once and waits until it unwinds', async () => {
    const fake = fakeEngine(root, { scripted: { run: ['gate'] } });
    const runner = setupRunner(root, fake);
    const { start } = client(runner);
    await start();
    await vi.waitFor(() => expect(fake.subs()).toContain('run'));
    expect(runner.busy()).toBe(true);
    expect(runner.interrupt()).toBe(true);
    expect(fake.interrupts).toEqual(['run']);
    let idle = false;
    const waiting = runner.idle().then(() => (idle = true));
    await new Promise((done) => setTimeout(done, 5));
    expect(idle).toBe(false);
    fake.release();
    await waiting;
    expect(runner.busy()).toBe(false);
    expect(runner.snapshot()).toMatchObject({ state: 'cancelled' });
    expect(runner.interrupt()).toBe(false);
  });

  // Round 2, finding 1: a saved environment continues only with everything the review showed.
  it.each([
    ['another web adapter layer', { webAdapterLayerVersion: 25 }],
    ['an option the summary does not show', { certificateArn: 'arn:aws:acm:x' }],
  ])('a saved environment with %s is refused', async (_name, answers) => {
    const fake = fakeEngine(root, { steps: { configured: true } });
    const { start, settle } = client(setupRunner(root, fake, { answers }));
    await start();
    expect(await settle()).toMatchObject({
      state: 'blocked',
      code: 'aws_web_environment_differs',
    });
    expect(fake.subs().filter((sub) => !['derive', 'status'].includes(sub))).toEqual([]);
  });

  it('a saved environment whose CA bundle changed since the review is refused', async () => {
    const fake = fakeEngine(root, { steps: { configured: true } });
    const { request, settle, json } = client(setupRunner(root, fake));
    await json('/review', NEW);
    await writeFile(
      join(root, '.authrim/aws/prod/rds-ca.pem'),
      PEM.replace('TUlJQ2Zha2U=', 'TUlJQ290aGVy')
    );
    expect((await request('/start', NEW)).status).toBe(202);
    expect(await settle()).toMatchObject({
      state: 'blocked',
      code: 'aws_web_environment_differs',
    });
    expect(fake.subs()).not.toContain('run');
  });

  // Round 2, finding 3: a build that ignores the first stop is killed by the second.
  it('a second stop forces a build that ignores the first, before the slot is released', async () => {
    const fake = fakeEngine(root);
    const runner = setupRunner(root, fake);
    const build = runner['io'].build as unknown as ReturnType<typeof vi.fn>;
    const seen: { stopGraceMs?: number; signals: string[] } = { signals: [] };
    build.mockImplementationOnce(
      (
        _step: unknown,
        _root: string,
        signal: AbortSignal,
        control: { force: AbortSignal; stopGraceMs: number }
      ) =>
        new Promise((resolveBuild) => {
          seen.stopGraceMs = control.stopGraceMs;
          signal.addEventListener('abort', () => seen.signals.push('stop'));
          // Ignores the stop; ends only when forced (the tree is gone when this resolves).
          control.force.addEventListener('abort', () => {
            seen.signals.push('force');
            resolveBuild({ ok: false, output: '' });
          });
        })
    );
    const { start, json, settle } = client(runner);
    await start();
    await vi.waitFor(() => expect(runner.snapshot().phase).toBe('build-runtime'));
    await json('/cancel');
    await new Promise((done) => setTimeout(done, 20));
    expect(runner.busy()).toBe(true);
    expect(seen.signals).toEqual(['stop']);
    await json('/cancel');
    expect(await settle()).toMatchObject({ state: 'cancelled', phase: 'build-runtime' });
    expect(seen.signals).toEqual(['stop', 'force']);
    expect(seen.stopGraceMs).toBeGreaterThan(0);
    expect(runner.busy()).toBe(false);
    expect(fake.subs()).not.toContain('configure');
  });

  // Round 2, finding 4: the host-record helper is collected before the slot is released.
  it('a failed run stops the host-record lookup and waits for it before releasing the slot', async () => {
    const fake = fakeEngine(root, {
      dns: 'manual',
      scripted: {
        domain: ['normal', 'gate'],
        run: [
          async (call) => {
            call.onProgress?.({ stage: 'console-dns', status: 'waiting' });
            await new Promise((done) => setTimeout(done, 5));
            return { ok: false, code: 'aws_setup_access_denied' };
          },
        ],
      },
    });
    const runner = setupRunner(root, fake);
    const { start, settle } = client(runner);
    await start();
    await vi.waitFor(() => expect(fake.subs().filter((sub) => sub === 'domain')).toHaveLength(2));
    await new Promise((done) => setTimeout(done, 20));
    // `run` failed, but the lookup is still in flight: the slot is held, the job not ended.
    expect(runner.busy()).toBe(true);
    expect(runner.snapshot().state).toBe('running');
    expect(fake.interrupts).toEqual(['domain']);
    fake.release();
    const ended = await settle();
    expect(ended).toMatchObject({ state: 'blocked', code: 'aws_setup_access_denied' });
    expect(ended.hostRecords).toEqual([]);
    expect(runner.busy()).toBe(false);
  });

  it('an interrupted run also stops the lookup, and idle() waits for it', async () => {
    const fake = fakeEngine(root, {
      dns: 'manual',
      scripted: {
        domain: ['normal', 'gate'],
        run: [
          (call) =>
            new Promise((resolveRun) => {
              call.onProgress?.({ stage: 'console-dns', status: 'waiting' });
              call.interrupts?.subscribe(() =>
                resolveRun({ ok: false, code: 'aws_setup_guided_interrupted' })
              );
            }),
        ],
      },
    });
    const runner = setupRunner(root, fake);
    const { start, json } = client(runner);
    await start();
    await vi.waitFor(() => expect(fake.subs().filter((sub) => sub === 'domain')).toHaveLength(2));
    await json('/cancel');
    let idle = false;
    const waiting = runner.idle().then(() => (idle = true));
    await new Promise((done) => setTimeout(done, 20));
    expect(idle).toBe(false);
    expect(fake.interrupts).toContain('domain');
    fake.release();
    await waiting;
    expect(runner.snapshot()).toMatchObject({ state: 'cancelled', hostRecords: [] });
  });

  // Round 3, finding 2: a saved environment names the profile it runs with.
  it("status and the snapshot name the saved environment's own profile", async () => {
    const fake = fakeEngine(root, {
      steps: { configured: true, run: 'blocked' },
      scripted: { run: [{ ok: false, code: 'aws_setup_login_required' }] },
    });
    const { json, request, settle } = client(setupRunner(root, fake, { profile: 'saved-ops' }));
    expect(await json('/status', { name: 'prod' })).toMatchObject({ profile: 'saved-ops' });
    await request('/continue', { name: 'prod' });
    expect(await settle()).toMatchObject({
      state: 'blocked',
      signInRequired: true,
      profile: 'saved-ops',
    });
  });

  it('a saved profile of another shape is not sent', async () => {
    const fake = fakeEngine(root, { steps: { configured: true } });
    const { json } = client(setupRunner(root, fake, { profile: '<img src=x>' }));
    const status = await json('/status', { name: 'prod' });
    expect(status.configured).toBe(true);
    expect(status).not.toHaveProperty('profile');
  });

  // Round 4, finding 1: the reviewed inputs are in the snapshot only until configure saved them.
  it('exposes the reviewed inputs while a new environment is not configured yet', async () => {
    const fake = fakeEngine(root);
    const runner = setupRunner(root, fake);
    const build = runner['io'].build as unknown as ReturnType<typeof vi.fn>;
    build.mockResolvedValueOnce({ ok: false, output: '' });
    const { start, json, settle } = client(runner);
    await start();
    const failed = await settle();
    expect(failed).toMatchObject({ state: 'failed', inputs: NEW });
    expect(failed.configured).not.toBe(true);
    // The retry after the review: once configured, the snapshot no longer carries them.
    await json('/review', NEW);
    await json('/start', NEW);
    const done = await settle();
    expect(done).toMatchObject({ state: 'done', configured: true });
    expect(done).not.toHaveProperty('inputs');
  });
});

describe('AWS web runner: the detailed log, the link and the first administrator', () => {
  let root: string;
  let logs: ReturnType<typeof vi.spyOn>[];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-aws-web-'));
    logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined)
    );
  });
  afterEach(async () => {
    for (const spy of logs) spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  });
  const ready = { configured: true, run: 'complete', console: 'complete', signingKeys: true };

  it('logs phases, engine steps, stages and the build, never a setup link', async () => {
    const fake = fakeEngine(root);
    const { start, settle, bodies } = client(
      setupRunner(root, fake, {
        buildLines: [
          'turbo: 12 tasks done',
          `opened ${SETUP_URL}`,
          `the token is ${SETUP_SECRET}`,
          'secret: s3cr3t-value',
        ],
      })
    );
    expect((await start()).status).toBe(202);
    const built = await settle();
    const log = built.log.join('\n');
    expect(log).toContain('phase: build-runtime');
    expect(log).toContain('build runtime: turbo: 12 tasks done');
    expect(log).toContain('engine run: started');
    expect(log).toContain('stage workload: running');
    expect(log).toContain('stage console-dns: waiting');
    expect(log).toContain('job ended: done');
    expect(built.logTotal).toBe(built.log.length);
    expect(built.jobId).toBe(1);
    // The setup link and anything token-shaped never reach the log (or any answer).
    expect(log).not.toContain('/setup/complete');
    expect(log).not.toContain(SETUP_SECRET);
    expect(log).not.toContain('s3cr3t-value');
    expect(log).not.toContain('PRIVATE_SENTINEL');
    expect(JSON.stringify(bodies)).not.toContain(SETUP_SECRET);
  });

  it('keeps only the latest lines of the log', async () => {
    const fake = fakeEngine(root);
    const lines = Array.from({ length: LOG_LINES + 150 }, (_, index) => `line ${index}`);
    const { start, settle } = client(setupRunner(root, fake, { buildLines: lines }));
    await start();
    const built = await settle();
    expect(built.log).toHaveLength(LOG_LINES);
    expect(built.logTotal).toBeGreaterThan(LOG_LINES + 150 * 2);
    expect(built.log.at(-1)).toContain('job ended: done');
    expect(built.log.join('\n')).not.toContain('line 0\n');
  });

  it('redacts a log line shaped like a setup link or a secret', () => {
    expect(redactLogLine(`open ${SETUP_URL}`)).toBeUndefined();
    expect(redactLogLine('see https://x.example/a?token=abc')).toBeUndefined();
    expect(redactLogLine(`value ${'A1b2'.repeat(11)} end`)).toBe('value [redacted] end');
    expect(redactLogLine('password=hunter2 ok')).toBe('password=[redacted]');
    expect(redactLogLine('password: "two words" then more')).toBe('password:[redacted]');
    expect(
      redactLogLine('export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY x')
    ).toBe('export AWS_SECRET_ACCESS_KEY=[redacted]');
    expect(redactLogLine('key wJalrXUtnFEMI/K7MDENG/bPxRfiCY+EXAMPLEKEY end')).toBe(
      'key [redacted] end'
    );
    expect(redactLogLine('id AKIAIOSFODNN7EXAMPLE end')).toBe('id [redacted] end');
    expect(redactLogLine('Authorization: Basic dXNlcjpwYXNz')).toBe('Authorization: [redacted]');
    expect(redactLogLine('DATABASE_URL=postgresql://admin:short.secret@db.example/db')).toBe(
      'DATABASE_URL=postgresql://[redacted]@db.example/db'
    );
    expect(redactLogLine('npm --password hunter2 publish')).toBe(
      'npm --password [redacted] publish'
    );
    expect(redactLogLine('"sessionToken": "abc def"')).toBe('"sessionToken":[redacted]');
    expect(redactLogLine('"token": "abc"')).toBe('"token":[redacted]');
    expect(redactLogLine('\u001b[32mgreen\u001b[0m')).toBe('green');
    expect(redactLogLine('   ')).toBeUndefined();
    expect(redactLogLine('x'.repeat(10) + ' ' + 'y '.repeat(400))?.length).toBeLessThanOrEqual(501);
  });

  it('a link asked for while the build hands over waits for it, instead of failing', async () => {
    const fake = fakeEngine(root, { scripted: { 'signing-keys': ['gate'] } });
    const { start, request, settle } = client(setupRunner(root, fake));
    await start();
    await vi.waitFor(() => expect(fake.subs()).toContain('signing-keys'));
    // The browser asks right as the build reaches its end (the job is still registered).
    const issuing = request('/issue-admin', { name: 'prod', email: NEW.email });
    await new Promise((done) => setTimeout(done, 5));
    fake.release();
    const issued = await issuing;
    expect(issued.status).toBe(200);
    expect(await issued.json()).toEqual({ setupUrl: SETUP_URL, expiresAt: expect.any(Number) });
    expect(fake.subs().indexOf('issue-admin')).toBeGreaterThan(fake.subs().indexOf('signing-keys'));
    expect(await settle((snapshot) => snapshot.phase === 'complete')).toMatchObject({
      state: 'done',
      job: 'admin',
    });
  });

  it('answers with the link even when the wait for the passkey cannot start', async () => {
    const fake = fakeEngine(root, { steps: ready });
    const runner = setupRunner(root, fake);
    const noted: string[] = [];
    const { json } = client(runner, (line) => noted.push(line));
    const normalIssue = fake.engine.run.bind(fake.engine);
    fake.engine.run = async (sub, args, call) => {
      const result = await normalIssue(sub, args, call);
      // The server starts shutting down while the engine issues: no new job may start.
      if (sub === 'issue-admin') runner.shutdown();
      return result;
    };
    const issued = await json('/issue-admin', { name: 'prod', email: NEW.email });
    expect(issued).toEqual({
      setupUrl: SETUP_URL,
      expiresAt: expect.any(Number),
      waitStarted: false,
      waitCode: 'aws_web_shutting_down',
    });
    expect(fake.subs()).toEqual(['issue-admin']);
    // The server notes the code (never the link).
    expect(noted).toEqual([
      'AWS setup: /issue-admin link issued, wait not started: aws_web_shutting_down',
    ]);
    expect(JSON.stringify(logs.map((spy) => spy.mock.calls))).not.toContain(SETUP_SECRET);
  });

  it('notes every refused request by its route and code only', async () => {
    const fake = fakeEngine(root, {
      steps: ready,
      scripted: { 'issue-admin': [{ ok: false, code: 'aws_admin_setup_pending_admin_conflict' }] },
    });
    const noted: string[] = [];
    const { json, request } = client(setupRunner(root, fake), (line) => noted.push(line));
    expect(await json('/issue-admin', { name: 'prod', email: NEW.email })).toMatchObject({
      status: 'blocked',
      code: 'aws_admin_setup_pending_admin_conflict',
      group: 'adminPendingConflict',
    });
    await request('/cancel', {});
    await request('/start', { ...NEW, email: 'nobody' });
    expect(noted).toEqual([
      'AWS setup: /issue-admin refused: aws_admin_setup_pending_admin_conflict',
      'AWS setup: /cancel refused: aws_web_no_operation',
      'AWS setup: /start refused: aws_web_input_invalid',
    ]);
    expect(noted.join('\n')).not.toContain('nobody');
  });

  it('waits for the console host to resolve here before issuing, unless told to go ahead', async () => {
    const fake = fakeEngine(root, { steps: ready });
    let resolves = false;
    const looked: string[] = [];
    const { json, request } = client(
      setupRunner(root, fake, {
        resolveHost: async (host) => {
          looked.push(host);
          return resolves;
        },
      })
    );
    expect(await json('/issue-admin', { name: 'prod', email: NEW.email })).toEqual({
      status: 'dns-pending',
      host: 'console.example.com',
    });
    expect(fake.subs()).not.toContain('issue-admin');
    expect(looked).toEqual(['console.example.com']);
    // Only a boolean may say "issue anyway".
    expect(
      (await request('/issue-admin', { name: 'prod', email: NEW.email, skipDnsCheck: 'yes' }))
        .status
    ).toBe(400);
    const anyway = await json('/issue-admin', {
      name: 'prod',
      email: NEW.email,
      skipDnsCheck: true,
    });
    expect(anyway.setupUrl).toBe(SETUP_URL);
    expect(looked).toHaveLength(1);
    resolves = true;
    await request('/cancel', {});
  });

  it('exposes the address a link was issued for, and where a saved run stopped', async () => {
    const fake = fakeEngine(root, {
      steps: { configured: true, run: 'inProgress', console: 'absent' },
      status: { stage: 'database', adminEmail: 'first@example.com' },
      scripted: { run: ['gate'] },
    });
    const { request, json, settle } = client(setupRunner(root, fake));
    await request('/continue', { name: 'prod' });
    await vi.waitFor(() => expect(fake.subs()).toContain('run'));
    const running = (await json('/snapshot')) as unknown as AwsGuidedSnapshot;
    expect(running).toMatchObject({ runStart: 'database', adminEmail: 'first@example.com' });
    fake.release();
    await settle();
    // A link issued now names the address the engine answered with.
    const fresh = fakeEngine(root, { steps: ready });
    const second = client(setupRunner(root, fresh));
    await second.json('/issue-admin', { name: 'prod', email: 'Second@Example.com' });
    expect(((await second.json('/snapshot')) as unknown as AwsGuidedSnapshot).adminEmail).toBe(
      'Second@Example.com'
    );
    await second.request('/cancel', {});
  });
});

describe('AWS web: the public hosts and the sign-in side', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'authrim-aws-web-hosts-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const HOSTS = { issuerHost: 'auth.example.com', loginHost: 'login.example.com' };
  const ready = {
    configured: true,
    run: 'complete',
    console: 'complete',
    signingKeys: true,
    issueAdmin: true,
    enrolled: true,
    closed: true,
    finalized: 'complete',
  };

  it('validates the issuer and login screen hosts, and takes the login screen on the console host', async () => {
    const runner = {
      snapshot: vi.fn(() => ({}) as AwsGuidedSnapshot),
      derive: vi.fn(async () => ({}) as never),
      status: vi.fn(async () => ({}) as never),
      review: vi.fn(async () => ({}) as never),
      startNew: vi.fn(() => ({}) as AwsGuidedSnapshot),
      continueExisting: vi.fn(() => ({}) as AwsGuidedSnapshot),
      issueAdmin: vi.fn(async () => ({}) as never),
      waitAdmin: vi.fn(() => ({}) as AwsGuidedSnapshot),
      cancel: vi.fn(() => ({}) as AwsGuidedSnapshot),
    };
    const { request } = client(runner);
    for (const [field, value] of [
      ['issuerHost', 'https://auth.example.com'],
      ['loginHost', 'login.example.com/x'],
      ['issuerHost', 7],
    ] as const) {
      const response = await request('/start', { ...NEW, [field]: value });
      expect(response.status, field).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'aws_web_input_invalid', field });
    }
    // Hosts without the console host they default to.
    const alone = await request('/derive', { profile: 'admin', issuerHost: 'auth.example.com' });
    expect(alone.status).toBe(400);
    expect(await alone.json()).toMatchObject({ code: 'aws_web_input_invalid', field: 'host' });
    expect(runner.review).not.toHaveBeenCalled();
    expect(runner.derive).not.toHaveBeenCalled();

    // The login screen on the console host while the issuer is elsewhere.
    const shared = { ...NEW, issuerHost: 'auth.example.com', loginHost: NEW.host };
    expect((await request('/review', shared)).status).toBe(200);
    expect(runner.review).toHaveBeenCalledWith(expect.objectContaining(shared));

    expect((await request('/start', { ...NEW, ...HOSTS })).status).toBe(202);
    expect(runner.startNew).toHaveBeenCalledWith({
      ...NEW,
      ...HOSTS,
      databaseClass: 'db.t4g.small',
    });
    await request('/derive', { profile: 'admin', host: NEW.host, ...HOSTS });
    expect(runner.derive).toHaveBeenCalledWith({ profile: 'admin', host: NEW.host, ...HOSTS });
  });

  it('asks about every host, shows them in the summary and writes both origins', async () => {
    const fake = fakeEngine(root);
    const { json, start, settle } = client(setupRunner(root, fake));
    await json('/derive', { profile: 'admin', host: NEW.host, ...HOSTS });
    expect(fake.calls.at(-1)?.args).toEqual([
      '--bootstrap-profile',
      'admin',
      '--console-host',
      'console.example.com',
      '--issuer-host',
      'auth.example.com',
      '--login-host',
      'login.example.com',
    ]);
    const review = await json('/review', { ...NEW, ...HOSTS });
    expect((review.summary as { rows: unknown[] }).rows).toEqual(
      expect.arrayContaining([
        { label: 'awsWeb.summary.console', value: 'https://console.example.com' },
        { label: 'awsWeb.summary.issuer', value: 'https://auth.example.com' },
        { label: 'awsWeb.summary.login', value: 'https://login.example.com' },
      ])
    );
    // A review of other hosts does not let /start build these.
    expect((await json('/start', NEW)).code).toBe('aws_web_review_required');
    expect((await start({ ...NEW, ...HOSTS } as typeof NEW)).status).toBe(202);
    await settle();
    expect(JSON.parse(await readFile(join(root, 'saved-answers.json'), 'utf8'))).toMatchObject({
      consoleOrigin: 'https://console.example.com',
      issuerOrigin: 'https://auth.example.com',
      loginUiOrigin: 'https://login.example.com',
    });
  });

  it('lists the records of every manual host, the later login host apart', async () => {
    const certificates = { regional: 'PENDING_VALIDATION', global: 'PENDING_VALIDATION' };
    const issued = { regional: 'ISSUED', global: 'ISSUED' };
    const domain = (distributions: boolean): GuidedEngineResult => ({
      ok: true,
      value: {
        status: 'manual',
        host: 'console.example.com',
        certificates,
        records: [{ name: '_a.console.example.com', type: 'CNAME', value: '_a.acm.aws' }],
        hosts: [
          {
            host: 'console.example.com',
            roles: ['admin'],
            mode: 'manual',
            certificates,
            records: [
              { name: '_a.console.example.com', type: 'CNAME', value: '_a.acm.aws' },
              ...(distributions
                ? [{ name: 'console.example.com', type: 'CNAME', value: 'd1.cloudfront.net' }]
                : []),
            ],
          },
          {
            host: 'auth.example.com',
            roles: ['issuer'],
            mode: 'manual',
            certificates: { global: 'PENDING_VALIDATION' },
            records: [
              { name: '_b.auth.example.com', type: 'CNAME', value: '_b.acm.aws' },
              ...(distributions
                ? [{ name: 'auth.example.com', type: 'CNAME', value: 'd2.cloudfront.net' }]
                : []),
            ],
          },
          {
            host: 'login.example.com',
            roles: ['login'],
            mode: 'manual',
            certificates: { global: 'PENDING_VALIDATION' },
            records: [{ name: '_c.login.example.com', type: 'CNAME', value: '_c.acm.aws' }],
          },
        ],
      },
    });
    const status = (hostsIssued: boolean): GuidedEngineResult => ({
      ok: true,
      value: {
        status: 'domain-status',
        certificates: issued,
        hosts: ['console.example.com', 'auth.example.com', 'login.example.com'].map((host) => ({
          host,
          roles: [],
          certificates: hostsIssued ? { global: 'ISSUED' } : { global: 'PENDING_VALIDATION' },
        })),
      },
    });
    const fake = fakeEngine(root, {
      dns: 'manual',
      scripted: {
        domain: [domain(false), domain(true)],
        'domain-status': [status(false), status(true)],
      },
    });
    const { start, settle } = client(setupRunner(root, fake));
    expect((await start()).status).toBe(202);
    const built = await settle();
    expect(built).toMatchObject({ state: 'done', phase: 'awaiting-admin', dnsMode: 'manual' });
    expect(built.manualHosts).toEqual([
      'console.example.com',
      'auth.example.com',
      'login.example.com',
    ]);
    expect(built).not.toHaveProperty('loginPendingHosts');
    expect(built.records).toEqual([
      { name: '_a.console.example.com', type: 'CNAME', value: '_a.acm.aws' },
      { name: '_b.auth.example.com', type: 'CNAME', value: '_b.acm.aws' },
      { name: '_c.login.example.com', type: 'CNAME', value: '_c.acm.aws' },
    ]);
    // Until every host's certificate is issued, the build waits.
    expect(fake.subs().filter((sub) => sub === 'domain-status')).toHaveLength(2);
    expect(built.hostRecords).toEqual([
      { name: 'console.example.com', type: 'CNAME', value: 'd1.cloudfront.net' },
      { name: 'auth.example.com', type: 'CNAME', value: 'd2.cloudfront.net' },
    ]);
  });

  it('prepares the sign-in side last, and only that once the administrator steps are done', async () => {
    const fake = fakeEngine(root, { steps: { ...ready, tenant: 'blocked' } });
    const { json, request, settle } = client(setupRunner(root, fake));
    expect(await json('/status', { name: 'prod' })).toMatchObject({
      progress: { finalized: 'complete', tenant: 'blocked' },
    });
    expect((await request('/continue', { name: 'prod' })).status).toBe(202);
    expect(await settle()).toMatchObject({ state: 'done', phase: 'complete', tenant: 'complete' });
    expect(fake.calls.filter((call) => call.sub !== 'status')).toEqual([
      { sub: 'run', args: ['--name', 'prod'] },
    ]);
  });

  it('names a sign-in side refusal as such, the console unaffected', async () => {
    const fake = fakeEngine(root, {
      steps: { ...ready, tenant: 'inProgress' },
      scripted: { run: [{ ok: false, code: 'aws_tenant_bootstrap_conflict' }] },
    });
    const { request, settle } = client(setupRunner(root, fake));
    expect((await request('/continue', { name: 'prod' })).status).toBe(202);
    expect(await settle()).toMatchObject({
      state: 'blocked',
      phase: 'tenant',
      code: 'aws_tenant_bootstrap_conflict',
      group: 'tenantNotReady',
    });
  });

  it('hands over the public addresses that do not answer as declared', async () => {
    const addresses = [
      { url: 'https://id.example.com/login', expected: 'served' as const, statusCode: 404 },
    ];
    const fake = fakeEngine(root, {
      steps: { ...ready, tenant: 'inProgress' },
      scripted: {
        run: [{ ok: false, code: 'aws_setup_guided_address_mismatch', addresses }],
      },
    });
    const { request, settle } = client(setupRunner(root, fake));
    expect((await request('/continue', { name: 'prod' })).status).toBe(202);
    expect(await settle()).toMatchObject({
      state: 'blocked',
      code: 'aws_setup_guided_address_mismatch',
      group: 'addressMismatch',
      addresses,
    });
    // The next attempt starts without them.
    expect((await request('/continue', { name: 'prod' })).status).toBe(202);
    expect(await settle()).not.toHaveProperty('addresses');
  });
});
