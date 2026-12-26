/**
 * The web wizard's side of the guided AWS setup: one job at a time in this server process, driving
 * the same engine subcommands as `aws init` (cli/commands/aws-guided.ts) through the shared steps
 * (core/aws-guided-steps.ts). The browser polls an in-memory snapshot fed from the engine's
 * `{stage, status}` progress lines; nothing of the engine's other output reaches it.
 *
 * Secrets: the browser never sends one (no MFA code, no key). The one-time setup URL of
 * `issue-admin` is returned to the one caller of `issueAdmin()` and kept nowhere else: not in the
 * snapshot, not in a file, not in a log. The snapshot's detailed log holds only the runner's own
 * lines (phases, engine subcommand names and codes, validated stage lines) and the build output,
 * every line through redactLogLine, which drops anything shaped like a setup link.
 */
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { join, resolve } from 'node:path';
import {
  createGuidedEngine,
  ENGINE_INTERRUPTED,
  ENGINE_STOPPED,
  ENGINE_STOPPED_FORCED,
  type GuidedEngine,
  type GuidedProgressEvent,
  type InterruptSource,
} from '../cli/commands/aws-guided-engine.js';
import {
  CaBundleError,
  digestCaFile,
  ensureCaBundle,
  type CaFetcher,
} from '../cli/commands/aws-guided-ca.js';
import { createGuidedIo, type GuidedIo } from '../cli/commands/aws-guided-io.js';
import {
  afterInfrastructure,
  buildGuidedAnswers,
  type AwsGuidedDatabaseClass,
  type GuidedAddressMismatch,
  certificatesIssued,
  DEFAULT_GUIDED_WRITES,
  DEFAULT_WEB_ADAPTER_LAYER_VERSION,
  deriveArguments,
  factHosts,
  GUIDED_CONSOLE_READY_STAGE,
  GUIDED_PRINCIPAL,
  GUIDED_PROFILE,
  DNS_POLL_MS,
  DOMAIN_RECORD_RETRY_MS,
  ENROLMENT_POLL_MS,
  GUIDED_BUILD_STEPS,
  GUIDED_WAIT_LIMIT_MS,
  guidedDnsFacts,
  guidedManualHosts,
  guidedRemainingSteps,
  guidedSummaryTable,
  guidedWebBlockedGroup,
  hostRecordRows,
  LOGIN_REQUIRED,
  manualRecordRows,
  MFA_INVALID,
  MFA_REQUIRED,
  NOT_CONFIGURED,
  plainText,
  PROCESS_FAILED,
  readAdminState,
  readGuidedProgress,
  readIssuedLink,
  resolveFinalizeWrites,
  resolveGuidedHosts,
  RUN_TIMEOUT,
  savedGuidedFacts,
  shouldAskForRecordsAgain,
  type AwsGuidedDatabase,
  type AwsGuidedWrites,
  type GuidedProgress,
  type GuidedRecord,
  type GuidedSummaryTable,
} from '../core/aws-guided-steps.js';

export const SIGN_IN_CODES: readonly string[] = [LOGIN_REQUIRED, MFA_REQUIRED, MFA_INVALID];
const STAGE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ACCOUNT_ID = /^\d{12}$/u;
/** How long a stopped build may take to end before its process tree is killed. */
export const BUILD_STOP_GRACE_MS = 10_000;
const INPUT_KEYS = ['name', 'profile', 'region', 'host', 'database', 'email'] as const;
const writesOf = (input: NewEnvironmentInput) => input.writes ?? DEFAULT_GUIDED_WRITES;
/** The issuer and login hosts with their defaults filled in (an omitted one is its default). */
const hostsOf = (input: NewEnvironmentInput) => {
  const hosts = resolveGuidedHosts(input);
  return `${hosts.issuerHost} ${hosts.loginHost}`;
};
const sameInput = (left: NewEnvironmentInput, right: NewEnvironmentInput) =>
  INPUT_KEYS.every((key) => left[key] === right[key]) &&
  left.databaseClass === right.databaseClass &&
  hostsOf(left) === hostsOf(right) &&
  writesOf(left) === writesOf(right) &&
  (left.sesFromAddress ?? '') === (right.sesFromAddress ?? '') &&
  (left.sesFromName ?? '') === (right.sesFromName ?? '');
const STAGE_STATUS = /^[A-Za-z][A-Za-z-]{0,31}$/u;
const MAX_STAGES = 64;
/** The detailed log keeps this many lines (the latest ones). */
export const LOG_LINES = 2000;
const LOG_LINE_LENGTH = 500;
/** How long the console host may take to resolve before the check counts it as not resolving. */
const HOST_LOOKUP_TIMEOUT_MS = 10_000;
const PROFILE_LIST_TIMEOUT_MS = 5_000;
const PROFILE_LIST_MAX_BYTES = 256 * 1024;
const MAX_PROFILES = 200;

// eslint-disable-next-line no-control-regex
const ANSI_CODE = /\u001b\[[0-9;?]*[A-Za-z]/gu;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/gu;
/** A setup link (`/setup/complete?token=`) or any URL with a `token` query parameter. */
const SETUP_LINK_SHAPE = /\/setup\/complete|[?&]token=/iu;
/**
 * A name that holds a secret (`password`, `AWS_SECRET_ACCESS_KEY`, `sessionToken`, `api-key` ...)
 * followed by `:` or `=`: everything after it on the line is masked, since a value may be quoted
 * and hold spaces.
 */
const SECRET_ASSIGNMENT =
  /([A-Za-z0-9_.-]*(?:token|secret|password|passwd|credential|access[_-]?key|private[_-]?key|api[_-]?key)[A-Za-z0-9_.-]*["']?\s*[:=]).*$/iu;
/** `Authorization: Basic ...` and the like: the scheme stays, the credential does not. */
const AUTH_HEADER = /\b((?:proxy-)?authorization\s*[:=]\s*).*$/iu;
/** The user and password of a URL (`scheme://user:password@host`). */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;
/** A secret given as a command-line argument (`--password hunter2`, `--token=...`). */
const SECRET_ARGUMENT =
  /(--?[A-Za-z0-9-]*(?:token|secret|password|passwd|credential|key)[A-Za-z0-9-]*)(?:\s+|=)\S+/giu;
/** An AWS access key id (the secret's companion; masked so a pair is never shown). */
const AWS_KEY_ID = /\b(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{12,}\b/gu;
/**
 * 32 or more characters of the base64 or URL-safe alphabets in a row: the shape of a setup token,
 * an AWS secret access key (40, with `/` and `+`), a key or a digest.
 */
const TOKEN_LIKE = /[A-Za-z0-9_+/=-]{32,}/gu;

/**
 * One line for the detailed log, or undefined when it must not be shown at all. A line shaped
 * like a setup link (or any `token=` query) is dropped whole; after a secret-holding name and its
 * `:` or `=` the rest of the line is masked, and so are authorization headers, a URL's user and
 * password, secrets given as command-line arguments, AWS key ids and long token-like runs (32 or
 * more base64 or URL-safe characters). Control characters and colour codes are removed; long lines are cut.
 */
export function redactLogLine(line: string): string | undefined {
  const plain = line.replace(ANSI_CODE, '').replace(CONTROL_CHARACTER, ' ');
  if (SETUP_LINK_SHAPE.test(plain)) return undefined;
  const masked = plain
    .replace(AUTH_HEADER, '$1[redacted]')
    .replace(URL_USERINFO, '$1[redacted]@')
    .replace(SECRET_ARGUMENT, '$1 [redacted]')
    .replace(SECRET_ASSIGNMENT, '$1[redacted]')
    .replace(AWS_KEY_ID, '[redacted]')
    .replace(TOKEN_LIKE, '[redacted]')
    .trimEnd();
  if (!masked.trim()) return undefined;
  return masked.length > LOG_LINE_LENGTH ? `${masked.slice(0, LOG_LINE_LENGTH)}…` : masked;
}

export class AwsGuidedWebError extends Error {
  constructor(
    readonly code: string,
    readonly field?: string
  ) {
    super(code);
  }
}

/** A job's end that the snapshot reports (never any engine or build output). */
class Stop extends Error {
  constructor(
    readonly kind: 'blocked' | 'cancelled' | 'failed',
    readonly code: string,
    readonly messageKey?: string,
    readonly params?: Record<string, string | number>,
    readonly addresses?: GuidedAddressMismatch[]
  ) {
    super(kind);
  }
}

export type AwsGuidedPhase =
  | 'status'
  | 'ca'
  | 'build-runtime'
  | 'build-console'
  | 'configure'
  | 'domain'
  | 'domain-records'
  | 'certificates'
  | 'run'
  | 'signing-keys'
  | 'awaiting-admin'
  | 'enrolment'
  | 'link-ended'
  | 'close-admin'
  | 'finalize'
  | 'tenant'
  | 'complete';

export interface AwsGuidedSnapshot {
  state: 'idle' | 'running' | 'stopping' | 'done' | 'blocked' | 'cancelled' | 'failed';
  job?: 'infrastructure' | 'admin';
  /** Counts the jobs of this server process: a new number is a new job (and a new log). */
  jobId: number;
  name?: string;
  phase?: AwsGuidedPhase;
  configured?: boolean;
  /** Engine stages seen during `run` / `finalize`, in order, with their latest status. */
  stages: { stage: string; status: string }[];
  /** The stage the saved `run` had reached when this job started (earlier ones are done). */
  runStart?: string;
  /** The detailed log: the latest LOG_LINES lines, each through redactLogLine. */
  log: string[];
  /** How many lines this job has logged in all (the browser appends only the new ones). */
  logTotal: number;
  code?: string;
  group?: string;
  signInRequired?: boolean;
  messageKey?: string;
  params?: Record<string, string | number>;
  /** The public addresses that did not answer as declared, or in time, when that ended the job. */
  addresses?: GuidedAddressMismatch[];
  dnsMode?: string;
  host?: string;
  /** The hosts whose DNS records the user creates (manual mode). */
  manualHosts: string[];
  records: GuidedRecord[];
  hostRecords: GuidedRecord[];
  /** The sign-in side, as status reports it: absent, inProgress, blocked or complete. */
  tenant?: string;
  /** An open setup link (issued earlier or just now): its expiry only, never its address. */
  linkExpiresAt?: number;
  linkIssuedEarlier?: boolean;
  /** The address the first setup link was issued for: the engine refuses any other one. */
  adminEmail?: string;
  enrolled?: boolean;
  writes?: AwsGuidedWrites;
  consoleUrl?: string;
  statePath?: string;
  cancelRequests: number;
  /** The AWS CLI profile the environment runs with (for the terminal sign-in guidance). */
  profile?: string;
  /**
   * A new environment's reviewed inputs (all public), only until `configure` saved it: a reloaded
   * page needs them to review and start again after the build failed or was stopped.
   */
  inputs?: NewEnvironmentInput;
}

export interface NewEnvironmentInput {
  name: string;
  profile: string;
  region: string;
  host: string;
  /** The RDS class of a `postgresql` environment. */
  databaseClass?: AwsGuidedDatabaseClass;
  /** The issuer host (absent: the console host). */
  issuerHost?: string;
  /** The login screen host (absent: the issuer host). */
  loginHost?: string;
  database: AwsGuidedDatabase;
  email: string;
  /**
   * The write set finalize enables (absent: the default). `configure` saves it in the
   * environment's guided record, so a finalize after a restart of the wizard still takes it.
   */
  writes?: AwsGuidedWrites;
  /** Opt-in Amazon SES sender address; absent keeps outbound email disabled (`0` extra USD/day). */
  sesFromAddress?: string;
  sesFromName?: string;
}

export interface AwsGuidedRunnerOptions {
  /** The Authrim source repository (the engine's root). */
  root: string;
  engine?: GuidedEngine;
  io?: Pick<GuidedIo, 'build' | 'writeAnswers' | 'readEnvironmentFile' | 'sleep' | 'now'>;
  fetchCaBundle?: CaFetcher;
  pollMs?: { dns?: number; enrolment?: number; records?: number };
  /**
   * Whether the console host resolves on this computer, as a browser here would see it. The
   * default asks the operating system's resolver (getaddrinfo, through dns.lookup), which is what
   * the browser uses, with its cache; dns.resolve4/resolve6 would ask the DNS servers directly
   * and miss a negative answer the system still holds.
   */
  resolveHost?: (host: string) => Promise<boolean>;
  /** Configured AWS CLI profile names on this computer (defaults to `aws configure list-profiles`). */
  listAwsProfiles?: () => Promise<string[]>;
}

/** What /issue-admin answers: the link (once), a DNS wait, or a refusal. */
export type IssueAdminResult =
  | {
      setupUrl: string;
      expiresAt: number;
      /** Only when the wait for the passkey could not start: the link is still valid. */
      waitStarted?: false;
      waitCode?: string;
    }
  | { status: 'dns-pending'; host: string }
  | Blocked;

/** The system resolver's answer for the host, within HOST_LOOKUP_TIMEOUT_MS. */
async function systemResolves(host: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((done) => {
    timer = setTimeout(() => done(false), HOST_LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      lookup(host, { all: true }).then(
        (addresses) => addresses.length > 0,
        () => false
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Configured AWS CLI profile names (`aws configure list-profiles`); empty on any failure. */
function systemAwsProfiles(): Promise<string[]> {
  return new Promise<string[]>((resolveProfiles) => {
    let settled = false;
    let output = '';
    let bytes = 0;
    const finish = (profiles: string[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProfiles(profiles);
    };
    const child = spawn('aws', ['configure', 'list-profiles'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish([]);
    }, PROFILE_LIST_TIMEOUT_MS);
    timer.unref();
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > PROFILE_LIST_MAX_BYTES) {
        child.kill('SIGKILL');
        finish([]);
        return;
      }
      output += chunk.toString('utf8');
    });
    child.once('error', () => finish([]));
    child.once('close', (code) => {
      if (code !== 0) {
        finish([]);
        return;
      }
      finish(output.split(/\r?\n/u));
    });
  });
}

type Blocked = { status: 'blocked'; code: string; group?: string; signInRequired: boolean };
const blocked = (code: string): Blocked => ({
  status: 'blocked',
  code,
  ...(guidedWebBlockedGroup(code) ? { group: guidedWebBlockedGroup(code) } : {}),
  signInRequired: SIGN_IN_CODES.includes(code),
});

/** Everything the review showed that the build depends on. */
interface Reviewed {
  input: NewEnvironmentInput;
  /** The environment was saved without a database class, so none is sent to `configure`. */
  unsized: boolean;
  accountId: string;
  principal: string;
  layer: number;
  caPath: string;
  caDigest: string;
}

const reviewedInput = ({ input, unsized }: Reviewed): NewEnvironmentInput =>
  unsized ? { ...input, databaseClass: undefined } : input;

/** Two records with the same keys and the same JSON-serializable values. */
const sameRecord = (left: Record<string, unknown>, right: Record<string, unknown>): boolean => {
  const keys = Object.keys(left).sort();
  return (
    keys.join('\n') === Object.keys(right).sort().join('\n') &&
    keys.every((key) => {
      const a = left[key];
      const b = right[key];
      if (
        a &&
        b &&
        typeof a === 'object' &&
        typeof b === 'object' &&
        !Array.isArray(a) &&
        !Array.isArray(b)
      ) {
        return sameRecord(a as Record<string, unknown>, b as Record<string, unknown>);
      }
      return JSON.stringify(a) === JSON.stringify(b);
    })
  );
};

interface Activity {
  kind: 'short' | 'job';
  controller: AbortController;
  /** Aborted by a second interrupt: a local build is then killed with its process tree. */
  force: AbortController;
  listeners: Set<() => void>;
  done: Promise<void>;
  release: () => void;
}

const emptySnapshot = (): AwsGuidedSnapshot => ({
  state: 'idle',
  jobId: 0,
  stages: [],
  log: [],
  logTotal: 0,
  manualHosts: [],
  records: [],
  hostRecords: [],
  cancelRequests: 0,
});

export class AwsGuidedWebRunner {
  private readonly root: string;
  private readonly engine: GuidedEngine;
  private readonly io: NonNullable<AwsGuidedRunnerOptions['io']>;
  private current: AwsGuidedSnapshot = emptySnapshot();
  private activity?: Activity;
  /** The inputs and the account of the last review: a new environment is built only from these. */
  private reviewed?: Reviewed;
  /** Set when the server starts shutting down: nothing new starts from then on. */
  private closing = false;
  private jobs = 0;

  constructor(private readonly options: AwsGuidedRunnerOptions) {
    this.root = resolve(options.root);
    this.engine = options.engine ?? createGuidedEngine(this.root);
    this.io = options.io ?? createGuidedIo();
  }

  snapshot(): AwsGuidedSnapshot {
    return structuredClone(this.current);
  }

  busy(): boolean {
    return this.activity !== undefined;
  }

  /** Resolves once nothing runs (the server's shutdown waits for this). */
  async idle(): Promise<void> {
    while (this.activity) await this.activity.done;
  }

  /** The server is shutting down: refuses every new activity, interrupts the current one once. */
  shutdown(): boolean {
    this.closing = true;
    return this.interrupt();
  }

  /** One interrupt to whatever runs (a second one is the engine's force), like Ctrl+C. */
  interrupt(): boolean {
    const activity = this.activity;
    if (!activity) return false;
    if (activity.controller.signal.aborted) activity.force.abort();
    activity.controller.abort();
    for (const listener of [...activity.listeners]) listener();
    return true;
  }

  cancel(): AwsGuidedSnapshot {
    if (this.activity?.kind !== 'job') throw new AwsGuidedWebError('aws_web_no_operation');
    this.current.cancelRequests += 1;
    if (this.current.state === 'running') this.current.state = 'stopping';
    this.interrupt();
    return this.snapshot();
  }

  // ---- profile discovery (local config only; never blocks a running job) -----------------------

  async listProfiles(): Promise<{ profiles: string[] }> {
    if (this.closing) throw new AwsGuidedWebError('aws_web_shutting_down');
    try {
      const raw = await (this.options.listAwsProfiles ?? systemAwsProfiles)();
      const seen = new Set<string>();
      const profiles: string[] = [];
      for (const entry of raw) {
        if (typeof entry !== 'string') continue;
        const trimmed = entry.trim();
        if (!GUIDED_PROFILE.test(trimmed) || seen.has(trimmed)) continue;
        seen.add(trimmed);
        profiles.push(trimmed);
        if (profiles.length >= MAX_PROFILES) break;
      }
      return { profiles };
    } catch {
      return { profiles: [] };
    }
  }

  // ---- short calls (one at a time, refused while a job runs) -----------------------------------

  async derive(input: {
    profile: string;
    region?: string;
    host?: string;
    issuerHost?: string;
    loginHost?: string;
  }) {
    return this.exclusive(async (activity) => {
      const value = await this.call(
        activity,
        'derive',
        deriveArguments(input.profile, input.region, input.host, input)
      );
      return {
        status: 'derived' as const,
        accountId: plainText(value.accountId, '?'),
        region: plainText(value.region, '?'),
        principal: plainText(value.bootstrapPrincipalArn, '?'),
        ...(input.host ? guidedDnsFacts(value) : {}),
      };
    });
  }

  async status(name: string) {
    return this.exclusive(async (activity) => {
      const progress = await this.probe(activity, name);
      if (!progress) return { status: 'status' as const, configured: false };
      let summary: GuidedSummaryTable | undefined;
      if (progress.run === 'absent') {
        const answers = (await this.io.readEnvironmentFile(this.root, name, 'answers.json')) ?? {};
        const config = (await this.io.readEnvironmentFile(this.root, name, 'config.json')) ?? {};
        const facts = savedGuidedFacts(answers, config, progress);
        summary = guidedSummaryTable(
          { ...facts, caDigest: (await digestCaFile(facts.caPath)) ?? '?' },
          name
        );
      }
      const profile = await this.savedProfile(name);
      return {
        status: 'status' as const,
        configured: true,
        progress,
        ...(profile ? { profile } : {}),
        ...(summary ? { summary } : {}),
      };
    });
  }

  /** The summary before anything is created; downloads (or reuses) the local RDS CA bundle. */
  async review(input: NewEnvironmentInput) {
    return this.exclusive(async (activity) => {
      this.reviewed = undefined;
      const derived = await this.call(
        activity,
        'derive',
        deriveArguments(input.profile, input.region, input.host, input)
      );
      const region = plainText(derived.region, input.region);
      // Saved answers without a class are an environment on the template defaults: it is shown
      // and configured that way, since the engine refuses a class added now.
      const saved = await this.io.readEnvironmentFile(this.root, input.name, 'answers.json');
      const unsized = saved?.database === 'postgresql' && saved.databaseClass === undefined;
      const sized = unsized ? { ...input, databaseClass: undefined } : input;
      const ca = await this.caBundle(activity, input.name, region);
      const facts = {
        account: plainText(derived.accountId, '?'),
        region,
        principal: plainText(derived.bootstrapPrincipalArn, '?'),
        host: input.host,
        ...factHosts(resolveGuidedHosts(input)),
        database: input.database,
        ...(sized.databaseClass ? { databaseClass: sized.databaseClass } : {}),
        layer: DEFAULT_WEB_ADAPTER_LAYER_VERSION,
        caPath: ca.path,
        caDigest: ca.sha256,
        email: input.email,
        ...guidedDnsFacts(derived),
        stacks: [],
        writes: writesOf(input),
      };
      // What /start may build: these inputs, in this account (configure refuses another one).
      if (ACCOUNT_ID.test(facts.account) && GUIDED_PRINCIPAL.test(facts.principal))
        this.reviewed = {
          input: { ...input },
          unsized,
          accountId: facts.account,
          principal: facts.principal,
          layer: facts.layer,
          caPath: facts.caPath,
          caDigest: facts.caDigest,
        };
      return { status: 'review' as const, summary: guidedSummaryTable(facts, input.name) };
    });
  }

  /**
   * Issues the setup link and starts waiting for the passkey. The URL goes only to this caller.
   *
   * Before the engine is asked, the console host must resolve on this computer (a link that does
   * not open yet is of no use, and a lookup that fails now is cached); `skipDnsCheck` issues
   * anyway. Once the engine has issued, the answer always carries the link: a wait that cannot
   * start is reported beside it (`waitStarted: false`), never instead of it.
   */
  async issueAdmin(
    name: string,
    email: string,
    options: { skipDnsCheck?: boolean } = {}
  ): Promise<IssueAdminResult> {
    await this.untilJobUnwinds();
    const outcome = await this.exclusive(async (activity) => {
      if (!options.skipDnsCheck) {
        const host = await this.consoleHost(name);
        if (host && !(await (this.options.resolveHost ?? systemResolves)(host)))
          return { status: 'dns-pending' as const, host };
      }
      const value = await this.call(activity, 'issue-admin', ['--name', name, '--email', email]);
      const issued = readIssuedLink(value);
      if (!issued) throw new Stop('blocked', PROCESS_FAILED);
      const issuedEmail = typeof value.email === 'string' ? value.email : email.toLowerCase();
      return { ...issued, email: issuedEmail };
    });
    if ('status' in outcome) return outcome;
    const { setupUrl, expiresAt, email: issuedEmail } = outcome;
    try {
      this.launch('admin', name, (activity) => this.adminJob(activity, name, expiresAt));
      this.current.adminEmail = issuedEmail;
      return { setupUrl, expiresAt };
    } catch (error) {
      const waitCode = error instanceof AwsGuidedWebError ? error.code : 'aws_web_operation_failed';
      if (this.current.name === name) this.current.adminEmail = issuedEmail;
      return { setupUrl, expiresAt, waitStarted: false, waitCode };
    }
  }

  /**
   * A job that has reached its end (the build ends at awaiting-admin, a wait at link-ended or
   * complete) may still be unwinding: a request that comes in right then waits for it instead of
   * being refused. Also when the build's last step (the signing keys) is about to hand over.
   */
  private async untilJobUnwinds() {
    const activity = this.activity;
    if (activity?.kind !== 'job' || this.current.state !== 'running') return;
    if (
      !['signing-keys', 'awaiting-admin', 'link-ended', 'complete'].includes(
        this.current.phase ?? ''
      )
    )
      return;
    await activity.done;
  }

  /** The console host of a saved environment (its answers' origin), if it has one. */
  private async consoleHost(name: string): Promise<string | undefined> {
    const answers = await this.io.readEnvironmentFile(this.root, name, 'answers.json');
    const origin = typeof answers?.consoleOrigin === 'string' ? answers.consoleOrigin : '';
    try {
      const url = new URL(origin);
      return url.protocol === 'https:' && url.hostname ? url.hostname : undefined;
    } catch {
      return undefined;
    }
  }

  // ---- jobs ------------------------------------------------------------------------------------

  /** Builds exactly what the last review showed; anything else needs a new review first. */
  startNew(input: NewEnvironmentInput): AwsGuidedSnapshot {
    const reviewed = this.reviewed;
    if (!this.activity && (!reviewed || !sameInput(reviewed.input, input)))
      throw new AwsGuidedWebError('aws_web_review_required');
    const pinned = structuredClone(reviewed as Reviewed);
    this.launch('infrastructure', input.name, (activity) =>
      this.infrastructureJob(activity, input.name, true, pinned)
    );
    this.current.profile ??= input.profile;
    this.current.inputs = { ...input };
    return this.snapshot();
  }

  continueExisting(name: string, confirmed: boolean): AwsGuidedSnapshot {
    this.launch('infrastructure', name, (activity) =>
      this.infrastructureJob(activity, name, confirmed)
    );
    return this.snapshot();
  }

  /** Keeps waiting for a link issued earlier (its address cannot be shown again). */
  waitAdmin(name: string): AwsGuidedSnapshot {
    this.launch('admin', name, (activity) => this.adminJob(activity, name));
    return this.snapshot();
  }

  private async infrastructureJob(
    activity: Activity,
    name: string,
    confirmed: boolean,
    fresh?: Reviewed
  ) {
    let progress = await this.probe(activity, name);
    if (fresh) {
      // A retry after configure saved the environment (an interrupt, a sign-in, a restart) goes
      // on with it only when it holds exactly what was reviewed; any other saved environment is
      // opened through "Saved environment", which shows its own saved settings.
      if (
        progress &&
        (!(await this.savedAsReviewed(name, fresh)) ||
          // What this environment's finalize would run with (the run's own rule).
          writesOf(fresh.input) !== resolveFinalizeWrites(progress))
      )
        throw new Stop('blocked', 'aws_web_environment_differs');
      if (!progress) {
        await this.prepare(activity, fresh);
        progress = await this.probe(activity, name);
      }
    }
    if (!progress) throw new Stop('blocked', NOT_CONFIGURED);
    this.current.configured = true;
    this.current.inputs = undefined;
    this.current.profile = (await this.savedProfile(name)) ?? this.current.profile;
    this.known(progress);
    if (progress.run === 'absent' && !confirmed)
      throw new Stop('blocked', 'aws_web_confirmation_required');
    const remaining = guidedRemainingSteps(progress);
    if (remaining.includes('infrastructure')) {
      await this.domainStep(activity, name);
      await this.runStep(activity, name);
      progress = afterInfrastructure(progress);
    }
    if (remaining.includes('signing-keys')) {
      this.phase('signing-keys');
      await this.call(activity, 'signing-keys', ['--name', name]);
    }
    if (remaining.includes('enrolment')) {
      if (progress.issueAdmin) {
        const admin = readAdminState(await this.call(activity, 'admin-status', ['--name', name]));
        if (!admin.enrolled) {
          if (admin.pending && admin.expiresAt !== undefined) {
            this.current.linkIssuedEarlier = true;
            this.current.linkExpiresAt = admin.expiresAt;
          }
          return this.phase('awaiting-admin');
        }
      } else return this.phase('awaiting-admin');
      progress = { ...progress, enrolled: true };
    }
    await this.finish(activity, name, progress);
  }

  /** Waits for the passkey, then closes the link and finalizes. */
  private async adminJob(activity: Activity, name: string, issuedExpiresAt?: number) {
    const progress = await this.probe(activity, name);
    if (!progress) throw new Stop('blocked', NOT_CONFIGURED);
    this.current.configured = true;
    this.current.inputs = undefined;
    this.current.profile = (await this.savedProfile(name)) ?? this.current.profile;
    this.known(progress);
    if (!progress.enrolled && !progress.closed && progress.finalized !== 'complete') {
      this.phase('enrolment');
      let expiresAt = issuedExpiresAt;
      for (;;) {
        const admin = readAdminState(await this.call(activity, 'admin-status', ['--name', name]));
        if (admin.enrolled) break;
        expiresAt ??= admin.expiresAt;
        this.current.linkExpiresAt = expiresAt;
        if (!admin.pending || expiresAt === undefined || this.io.now() > expiresAt) {
          this.current.linkExpiresAt = undefined;
          return this.phase('link-ended');
        }
        await this.wait(activity, this.options.pollMs?.enrolment ?? ENROLMENT_POLL_MS);
      }
    }
    await this.finish(activity, name, { ...progress, enrolled: true });
  }

  private async finish(activity: Activity, name: string, progress: GuidedProgress) {
    this.current.enrolled = true;
    this.current.linkExpiresAt = undefined;
    let writes = progress.writes;
    if (progress.finalized !== 'complete') {
      if (!progress.closed) {
        this.phase('close-admin');
        await this.call(activity, 'close-admin', ['--name', name]);
      }
      this.phase('finalize');
      // The choice saved at configure (status reports it), else the default.
      const chosen = resolveFinalizeWrites(progress);
      await this.call(activity, 'finalize', ['--name', name, '--writes', chosen], (event) =>
        this.onStage(event)
      );
      writes = (await this.probe(activity, name))?.writes ?? chosen;
    }
    if (progress.tenant !== 'complete') {
      // The sign-in side: the rest of the run, once the console and its administrator are done.
      this.phase('tenant');
      await this.call(activity, 'run', ['--name', name], (event) => this.onStage(event));
      this.current.tenant = 'complete';
    }
    const answers = (await this.io.readEnvironmentFile(this.root, name, 'answers.json')) ?? {};
    this.current.writes = writes;
    this.current.consoleUrl = plainText(answers.consoleOrigin, '');
    this.current.statePath = join(this.root, '.authrim', 'aws', name);
    this.phase('complete');
  }

  /** CA bundle, the workspace builds and `configure`: nothing is created in AWS before this. */
  private async prepare(activity: Activity, reviewed: Reviewed) {
    const { input, accountId } = reviewed;
    this.phase('ca');
    const ca = await this.caBundle(activity, input.name, input.region);
    // The bundle the summary showed (it is reused, so a difference means it changed meanwhile).
    if (ca.path !== reviewed.caPath || ca.sha256 !== reviewed.caDigest) {
      this.reviewed = undefined;
      throw new Stop('blocked', 'aws_web_review_required');
    }
    for (const step of GUIDED_BUILD_STEPS) {
      this.phase(step.id === 'runtime' ? 'build-runtime' : 'build-console');
      // The build's output is never kept: a failure names the step only.
      // A stop asks the build to end (SIGINT); a second stop, or the build still running
      // BUILD_STOP_GRACE_MS after the first, kills its whole process tree. The call returns only
      // once that tree is gone, so the job slot is never released with a build still running.
      const result = await this.io.build(
        { command: step.command, args: [...step.args] },
        this.root,
        activity.controller.signal,
        {
          force: activity.force.signal,
          stopGraceMs: BUILD_STOP_GRACE_MS,
          // Shown in the detailed log only, line by line through redactLogLine.
          onOutput: (line) => this.log(`build ${step.id}: ${line}`),
        }
      );
      if (activity.controller.signal.aborted) throw new Stop('cancelled', 'interrupted');
      if (!result.ok) throw new Stop('failed', `aws_web_build_failed_${step.id}`);
    }
    this.phase('configure');
    const answers = buildGuidedAnswers({
      ...reviewedInput(reviewed),
      layer: reviewed.layer,
      caPath: ca.path,
    });
    const file = await this.io.writeAnswers(answers);
    try {
      await this.call(activity, 'configure', [
        '--answers',
        file.path,
        '--expected-account',
        accountId,
        '--expected-principal',
        reviewed.principal,
        // Saved by the engine in the guided record, for finalize (also after a restart).
        ...(input.writes !== undefined ? ['--writes', input.writes] : []),
      ]);
      this.current.configured = true;
      this.current.inputs = undefined;
    } finally {
      await file.cleanup();
    }
  }

  /** The profile a saved environment runs with: its config's bootstrap profile (a name only). */
  private async savedProfile(name: string): Promise<string | undefined> {
    const config = await this.io.readEnvironmentFile(this.root, name, 'config.json');
    const identities = (config?.identities ?? {}) as Record<string, Record<string, unknown>>;
    const profile = identities.bootstrap?.profile;
    return typeof profile === 'string' && GUIDED_PROFILE.test(profile) ? profile : undefined;
  }

  /**
   * Whether the saved environment was configured from exactly what the review showed: every
   * saved answer (an option set elsewhere, such as another layer or a certificate, differs), the
   * account, the bootstrap principal and the CA bundle's content.
   */
  private async savedAsReviewed(name: string, reviewed: Reviewed) {
    const answers = await this.io.readEnvironmentFile(this.root, name, 'answers.json');
    const config = await this.io.readEnvironmentFile(this.root, name, 'config.json');
    if (!answers || !config) return false;
    const expected = buildGuidedAnswers({
      ...reviewedInput(reviewed),
      layer: reviewed.layer,
      caPath: reviewed.caPath,
    });
    const target = (config.target ?? {}) as Record<string, unknown>;
    const identities = (config.identities ?? {}) as Record<string, Record<string, unknown>>;
    if (
      !sameRecord(answers, expected) ||
      target.accountId !== reviewed.accountId ||
      identities.bootstrap?.principalArn !== reviewed.principal
    )
      return false;
    const caPath = typeof answers.caBundlePath === 'string' ? answers.caBundlePath : '';
    return (await digestCaFile(caPath)) === reviewed.caDigest;
  }

  private async domainStep(activity: Activity, name: string) {
    this.phase('domain');
    let described = await this.call(activity, 'domain', ['--name', name]);
    this.current.host = String(described.host);
    this.current.manualHosts = guidedManualHosts(described);
    this.current.dnsMode =
      this.current.manualHosts.length > 0 ? 'manual' : String(described.status);
    if (this.current.dnsMode !== 'manual') return;
    for (let attempt = 0; shouldAskForRecordsAgain(described, attempt); attempt += 1) {
      this.phase('domain-records');
      await this.wait(activity, this.options.pollMs?.records ?? DOMAIN_RECORD_RETRY_MS);
      described = await this.call(activity, 'domain', ['--name', name]);
    }
    this.current.records = manualRecordRows(described);
    if (certificatesIssued(described)) return;
    this.phase('certificates');
    const deadline = this.io.now() + GUIDED_WAIT_LIMIT_MS;
    for (;;) {
      const status = await this.call(activity, 'domain-status', ['--name', name]);
      if (certificatesIssued(status)) return;
      if (this.io.now() > deadline) throw new Stop('blocked', RUN_TIMEOUT);
      await this.wait(activity, this.options.pollMs?.dns ?? DNS_POLL_MS);
    }
  }

  private async runStep(activity: Activity, name: string) {
    this.phase('run');
    const snapshot = this.current;
    // The host-record lookup runs beside `run` on its own interruptible activity: if `run` ends
    // in any other way than success it is stopped, and it is always collected before this
    // returns, so the job slot is never released while it still runs.
    const helper = this.helperOf(activity);
    let hostRecordTask: Promise<void> | undefined;
    let succeeded = false;
    try {
      // Up to the console: the sign-in side follows once the administrator exists.
      const through = ['--through', GUIDED_CONSOLE_READY_STAGE];
      await this.call(activity, 'run', ['--name', name, ...through], (event) => {
        this.onStage(event);
        // Manual DNS, once the distributions exist: the records that make the hosts reach them.
        if (
          (event.stage === 'console-dns' || event.stage === 'hosts-dns') &&
          event.status === 'waiting' &&
          this.current.dnsMode === 'manual'
        )
          hostRecordTask ??= this.call(helper.activity, 'domain', ['--name', name])
            .then((described) => {
              if (helper.activity.controller.signal.aborted || this.current !== snapshot) return;
              const hosts = snapshot.manualHosts.length
                ? snapshot.manualHosts
                : [snapshot.host ?? ''];
              snapshot.hostRecords = hostRecordRows(described, hosts);
            })
            .catch(() => undefined);
      });
      succeeded = true;
    } finally {
      // One stop only: a second one would be the engine's forced stop.
      if (!succeeded && !helper.activity.controller.signal.aborted) helper.stop();
      await hostRecordTask;
      helper.dispose();
    }
  }

  /** An activity that follows `parent`'s interrupts and can also be stopped on its own. */
  private helperOf(parent: Activity) {
    const activity: Activity = {
      kind: parent.kind,
      controller: new AbortController(),
      force: new AbortController(),
      listeners: new Set(),
      done: Promise.resolve(),
      release: () => undefined,
    };
    const stop = () => {
      if (activity.controller.signal.aborted) activity.force.abort();
      activity.controller.abort();
      for (const listener of [...activity.listeners]) listener();
    };
    parent.listeners.add(stop);
    if (parent.controller.signal.aborted) activity.controller.abort();
    return { activity, stop, dispose: () => parent.listeners.delete(stop) };
  }

  // ---- plumbing --------------------------------------------------------------------------------

  /** What the saved progress says that the browser shows: where `run` stopped, the admin address. */
  private known(progress: GuidedProgress) {
    // The engine names a stage only while `run` (the console included) is unfinished.
    if (progress.stage) this.current.runStart = progress.stage;
    if (progress.adminEmail) this.current.adminEmail = progress.adminEmail;
    if (progress.tenant) this.current.tenant = progress.tenant;
  }

  /** One line of the detailed log (redacted; the oldest lines go once LOG_LINES are kept). */
  private log(line: string) {
    const text = redactLogLine(line);
    if (text === undefined) return;
    const snapshot = this.current;
    const time = new Date(this.io.now()).toTimeString().slice(0, 8);
    snapshot.log.push(`[${time}] ${text}`);
    if (snapshot.log.length > LOG_LINES) snapshot.log.splice(0, snapshot.log.length - LOG_LINES);
    snapshot.logTotal += 1;
  }

  private phase(phase: AwsGuidedPhase) {
    this.current.phase = phase;
    this.log(`phase: ${phase}`);
  }

  private onStage(event: GuidedProgressEvent) {
    if (!STAGE.test(event.stage) || !STAGE_STATUS.test(event.status)) return;
    this.log(`stage ${event.stage}: ${event.status}`);
    const stages = this.current.stages;
    const last = stages.at(-1);
    if (last?.stage === event.stage) last.status = event.status;
    else if (stages.length < MAX_STAGES) stages.push({ stage: event.stage, status: event.status });
  }

  private async probe(activity: Activity, name: string): Promise<GuidedProgress | undefined> {
    try {
      return readGuidedProgress(await this.call(activity, 'status', ['--name', name]));
    } catch (error) {
      if (error instanceof Stop && error.code === NOT_CONFIGURED) return undefined;
      throw error;
    }
  }

  private async caBundle(activity: Activity, name: string, region: string) {
    try {
      const bundle = await ensureCaBundle({
        root: this.root,
        name,
        region,
        fetcher: this.options.fetchCaBundle,
        signal: activity.controller.signal,
      });
      if (activity.controller.signal.aborted) throw new Stop('cancelled', 'interrupted');
      return bundle;
    } catch (error) {
      if (activity.controller.signal.aborted) throw new Stop('cancelled', 'interrupted');
      if (error instanceof CaBundleError)
        throw new Stop(
          'failed',
          'aws_web_ca_failed',
          error.messageKey.replace(/^awsGuided\./u, 'awsWeb.'),
          error.params
        );
      throw error;
    }
  }

  /** One engine subcommand; any refusal ends the job (the browser offers Retry). */
  private async call(
    activity: Activity,
    subcommand: string,
    args: string[],
    onProgress?: (event: GuidedProgressEvent) => void
  ): Promise<Record<string, unknown>> {
    if (activity.controller.signal.aborted) throw new Stop('cancelled', 'interrupted');
    // The subcommand's name and its result code only: never its arguments or its answer.
    const logged = activity.kind === 'job';
    if (logged) this.log(`engine ${subcommand}: started`);
    const interrupts: InterruptSource = {
      subscribe(listener) {
        activity.listeners.add(listener);
        return () => activity.listeners.delete(listener);
      },
    };
    const result = await this.engine.run(subcommand, args, {
      onProgress,
      signal: activity.controller.signal,
      interrupts,
    });
    if (logged) this.log(`engine ${subcommand}: ${result.ok ? 'done' : result.code}`);
    if (result.ok) return result.value;
    if (result.code === ENGINE_STOPPED_FORCED) throw new Stop('blocked', result.code);
    if (
      activity.controller.signal.aborted ||
      result.code === ENGINE_INTERRUPTED ||
      result.code === ENGINE_STOPPED
    )
      throw new Stop('cancelled', 'interrupted');
    throw new Stop('blocked', result.code, undefined, undefined, result.addresses);
  }

  private async wait(activity: Activity, ms: number) {
    await this.io.sleep(ms, activity.controller.signal);
    if (activity.controller.signal.aborted) throw new Stop('cancelled', 'interrupted');
  }

  private begin(kind: Activity['kind']): Activity {
    if (this.closing) throw new AwsGuidedWebError('aws_web_shutting_down');
    if (this.activity) throw new AwsGuidedWebError('aws_web_operation_running');
    let release = () => undefined as void;
    const done = new Promise<void>((resolveDone) => (release = resolveDone));
    const activity: Activity = {
      kind,
      controller: new AbortController(),
      force: new AbortController(),
      listeners: new Set(),
      done,
      release,
    };
    this.activity = activity;
    return activity;
  }

  private end(activity: Activity) {
    if (this.activity === activity) this.activity = undefined;
    activity.release();
  }

  /** A short call: an engine refusal is an answer (`status: 'blocked'`), not an error. */
  private async exclusive<T>(work: (activity: Activity) => Promise<T>): Promise<T | Blocked> {
    const activity = this.begin('short');
    try {
      return await work(activity);
    } catch (error) {
      if (error instanceof Stop) {
        if (error.kind === 'failed')
          return {
            ...blocked(error.code),
            ...(error.messageKey ? { messageKey: error.messageKey, params: error.params } : {}),
          };
        return blocked(error.kind === 'cancelled' ? ENGINE_STOPPED : error.code);
      }
      throw new AwsGuidedWebError('aws_web_operation_failed');
    } finally {
      this.end(activity);
    }
  }

  private launch(
    job: 'infrastructure' | 'admin',
    name: string,
    work: (activity: Activity) => Promise<void>
  ) {
    const activity = this.begin('job');
    const previous = this.current;
    this.jobs += 1;
    this.current = {
      ...emptySnapshot(),
      jobId: this.jobs,
      state: 'running',
      job,
      name,
      phase: 'status',
      // What is known about the environment carries over between its own jobs.
      ...(previous.name === name
        ? {
            configured: previous.configured,
            dnsMode: previous.dnsMode,
            host: previous.host,
            manualHosts: previous.manualHosts,
            records: previous.records,
            hostRecords: previous.hostRecords,
            profile: previous.profile,
            adminEmail: previous.adminEmail,
          }
        : {}),
    };
    const snapshot = this.current;
    void (async () => {
      try {
        await work(activity);
        snapshot.state = 'done';
      } catch (error) {
        if (error instanceof Stop) {
          snapshot.state = error.kind === 'cancelled' ? 'cancelled' : error.kind;
          if (error.kind !== 'cancelled') {
            const reason = blocked(error.code);
            snapshot.code = reason.code;
            snapshot.group = reason.group;
            snapshot.signInRequired = reason.signInRequired;
            if (error.addresses) snapshot.addresses = error.addresses;
            if (error.messageKey) {
              snapshot.messageKey = error.messageKey;
              snapshot.params = error.params;
            }
          }
        } else {
          snapshot.state = 'failed';
          snapshot.code = 'aws_web_operation_failed';
        }
      } finally {
        if (this.current === snapshot)
          this.log(`job ended: ${snapshot.state}${snapshot.code ? ` ${snapshot.code}` : ''}`);
        this.end(activity);
      }
    })();
  }
}
