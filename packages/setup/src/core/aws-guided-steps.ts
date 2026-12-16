/**
 * The UI-independent steps of the guided AWS setup, shared by the terminal (`aws init`,
 * cli/commands/aws-guided.ts) and the web setup wizard (web/aws-guided-runner.ts).
 *
 * Everything here is pure or reads only public local files: the rules for the answers, how the
 * engine's `status` reads, which steps are left, the arguments of the engine's subcommands, the
 * workspace builds, the certificate / DNS predicates and the summary shown before anything is
 * created. Every AWS fact and action stays in the engine (packages/ar-runtime-aws).
 */

export type AwsGuidedWrites =
  | 'users'
  | 'clients'
  | 'directory'
  | 'administration'
  | 'settings'
  | 'none';
export type AwsGuidedDatabase = 'postgresql' | 'aurora-postgresql';

export const AWS_GUIDED_WRITES: readonly AwsGuidedWrites[] = [
  'users',
  'clients',
  'directory',
  'administration',
  'settings',
  'none',
];
export const AWS_GUIDED_DATABASES: readonly AwsGuidedDatabase[] = [
  'postgresql',
  'aurora-postgresql',
];
/** What `finalize` enables when nothing else was chosen (the CLI's default for `--writes`). */
export const DEFAULT_GUIDED_WRITES: AwsGuidedWrites = 'clients';
/** The write sets the web wizard offers a new environment (the CLI's `--writes` takes them all). */
export const AWS_WEB_GUIDED_WRITES: readonly AwsGuidedWrites[] = ['clients', 'users'];

/**
 * The pinned default of the Lambda Web Adapter arm64 layer version the console runs on: the version
 * the project's real-AWS console trial used. `--web-adapter-layer-version` overrides it.
 */
export const DEFAULT_WEB_ADAPTER_LAYER_VERSION = 30;

// Same rule as the engine's ENVIRONMENT_NAME (setup-execution-plan.mjs): the endings below are the
// suffixes of this environment's own stack names, so a name ending in one would collide with
// another environment's stacks.
export const GUIDED_ENVIRONMENT_NAME =
  /^(?!.*(?:-bootstrap|-bootstrap-aurora|-bootstrap-kms|-bootstrap-task|-access|-db|-workload|-console|-console-roles)$)[a-z][a-z0-9-]{0,27}$/u;
export const GUIDED_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/u;
export const GUIDED_HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
export const GUIDED_EMAIL = /^[^\s@]+@[^\s@]+$/u;
/** An AWS CLI profile name as the web wizard accepts it (never an option-like value). */
export const GUIDED_PROFILE = /^[A-Za-z0-9_+=,.@][A-Za-z0-9_+=,.@-]{0,127}$/u;
/** A bootstrap principal as the engine's derive reports it (an IAM role or user). */
export const GUIDED_PRINCIPAL = /^arn:aws:iam::\d{12}:(?:role|user)\/[A-Za-z0-9/+=,.@_-]{1,512}$/u;

/** The engine's codes the front ends act on (the engine's own contract). */
export const MFA_REQUIRED = 'aws_setup_operator_mfa_required';
export const MFA_INVALID = 'aws_setup_operator_mfa_invalid';
export const LOGIN_REQUIRED = 'aws_setup_login_required';
export const NOT_CONFIGURED = 'aws_setup_guided_not_configured';
export const REGION_REQUIRED = 'aws_setup_guided_region_required';
export const CONSOLE_BUILD_MISSING = 'aws_setup_guided_console_build_missing';
export const RUN_TIMEOUT = 'aws_setup_guided_run_timeout';
/** The front ends' own code for a result the engine should never give (no URL, no expiry). */
export const PROCESS_FAILED = 'aws_setup_process_failed';
export const SOURCE_MISSING = 'aws_setup_source_missing';

/** How long certificates and the console host may take before the setup gives up. */
export const GUIDED_WAIT_LIMIT_MS = 2 * 60 * 60_000;
/** Manual DNS: how often (and how many times) the certificate records are asked for again. */
export const DOMAIN_RECORD_ATTEMPTS = 12;
export const DOMAIN_RECORD_RETRY_MS = 5000;
export const DNS_POLL_MS = 15_000;
export const ENROLMENT_POLL_MS = 5000;

/** Blocked codes grouped by the message that explains them (`awsGuided.blocked.<group>`). */
export const GUIDED_BLOCKED_GROUPS: Record<string, readonly string[]> = {
  login: [LOGIN_REQUIRED, 'aws_setup_credential_cache_access_denied'],
  access: ['aws_setup_access_denied'],
  mfa: [MFA_REQUIRED, MFA_INVALID],
  timeout: [RUN_TIMEOUT],
  inputs: [
    'aws_setup_plan_inputs_changed',
    'aws_setup_guided_inputs_changed',
    'aws_setup_guided_finalize_inputs_changed',
    'aws_setup_guided_config_changed',
  ],
  consoleBuild: [CONSOLE_BUILD_MISSING, 'aws_setup_guided_console_start_missing'],
  dnsConflict: ['aws_setup_guided_domain_record_conflict'],
  cli: ['aws_setup_cli_missing'],
  answers: ['aws_setup_guided_answers_changed'],
  accountChanged: ['aws_setup_guided_expected_account_mismatch'],
  principalChanged: ['aws_setup_guided_expected_principal_mismatch'],
  principalUnsupported: ['aws_setup_guided_bootstrap_principal_unsupported'],
  locked: ['aws_setup_locked'],
  staleLock: ['aws_setup_stale_lock_requires_review', 'aws_setup_guided_interrupted_forced'],
  cliHistory: ['aws_setup_cli_history_enabled', 'aws_setup_cli_history_unknown'],
  interrupted: ['aws_setup_guided_interrupted'],
  zoneAmbiguous: [
    'aws_setup_guided_domain_zone_ambiguous',
    'aws_setup_guided_domain_zone_lookup_incomplete',
  ],
  processFailed: [PROCESS_FAILED],
  sourceMissing: [SOURCE_MISSING],
  usersNewEnvironment: [
    'aws_setup_users_requires_new_environment',
    'aws_db_bootstrap_users_requires_new_environment',
  ],
  writesDowngrade: ['aws_setup_guided_writes_downgrade_unsupported'],
};

/** The message group of a blocked code, or undefined for a code without its own message. */
export function guidedBlockedGroup(code: string): string | undefined {
  for (const [group, codes] of Object.entries(GUIDED_BLOCKED_GROUPS))
    if (codes.includes(code)) return group;
  return undefined;
}

/**
 * The web wizard's own message groups (`awsWeb.blocked.<group>`, else `awsGuided.blocked.<group>`)
 * for the engine's other codes: every `aws_setup_guided_*` and `aws_admin_setup_*` code the engine
 * can return has a worded message in the wizard (aws-guided-steps.test.ts derives the list from
 * the engine's source). The terminal keeps GUIDED_BLOCKED_GROUPS only.
 */
export const GUIDED_WEB_BLOCKED_GROUPS: Record<string, readonly string[]> = {
  adminPendingConflict: ['aws_admin_setup_pending_admin_conflict'],
  adminClosed: ['aws_admin_setup_closed', 'aws_setup_guided_admin_setup_closed'],
  adminHasPasskey: ['aws_admin_setup_admin_has_passkey'],
  adminInactive: ['aws_admin_setup_admin_inactive'],
  adminNotEnrolled: ['aws_admin_setup_not_enrolled', 'aws_setup_guided_finalize_requires_close'],
  adminSetupState: ['aws_admin_setup_role_missing', 'aws_admin_setup_profile_not_setup'],
  consoleNotReady: ['aws_setup_guided_console_not_ready'],
  notConfigured: [NOT_CONFIGURED],
  regionRequired: [REGION_REQUIRED],
  runIncomplete: [
    'aws_setup_guided_run_incomplete',
    'aws_setup_guided_finalize_requires_complete_phase_one',
  ],
  finalizeStarted: [
    'aws_setup_guided_finalize_started',
    'aws_setup_guided_finalize_requires_open_phase_one',
  ],
  certificate: [
    'aws_setup_guided_domain_certificate_not_issuable',
    'aws_setup_guided_domain_certificate_request_unresolved',
  ],
  inputs: [
    'aws_setup_guided_finalize_source_changed',
    'aws_setup_guided_console_package_changed',
    'aws_setup_guided_console_static_mismatch',
    'aws_setup_guided_console_state_plan_mismatch',
    'aws_setup_guided_console_dependency_changed',
    'aws_setup_guided_region_mismatch',
  ],
  answers: ['aws_setup_guided_domain_changed'],
  consoleBuild: [
    'aws_setup_guided_console_package_failed',
    'aws_setup_guided_console_package_invalid',
    'aws_setup_guided_console_start_build_failed',
    'aws_setup_guided_console_static_invalid',
  ],
  unexpectedAws: [
    'aws_setup_guided_domain_response_invalid',
    'aws_setup_guided_console_output_invalid',
    'aws_setup_guided_identity_invalid',
    'aws_setup_guided_prefix_list_invalid',
    'aws_setup_guided_finalize_state_invalid',
    'aws_setup_guided_origin_verify_secret_source_invalid',
  ],
  localState: [
    'aws_setup_guided_record_invalid',
    'aws_setup_guided_directory_invalid',
    'aws_setup_guided_answers_invalid',
    'aws_setup_guided_name_invalid',
  ],
  internal: [
    'aws_setup_guided_arguments_invalid',
    'aws_setup_guided_stage_unknown',
    'aws_setup_guided_console_origin_invalid',
    'aws_setup_guided_console_not_planned',
    'aws_setup_guided_domain_not_prepared',
  ],
};
/** Codes the engine builds with a variable ending (`console_output_missing_<output>`). */
export const GUIDED_WEB_BLOCKED_PREFIXES: readonly (readonly [string, string])[] = [
  ['aws_setup_guided_console_output_missing_', 'unexpectedAws'],
];

/** The wizard's message group of a blocked code: the terminal's group first, then its own. */
export function guidedWebBlockedGroup(code: string): string | undefined {
  const shared = guidedBlockedGroup(code);
  if (shared) return shared;
  for (const [group, codes] of Object.entries(GUIDED_WEB_BLOCKED_GROUPS))
    if (codes.includes(code)) return group;
  for (const [prefix, group] of GUIDED_WEB_BLOCKED_PREFIXES)
    if (code.startsWith(prefix) && /^[a-z0-9_]{1,100}$/u.test(code)) return group;
  return undefined;
}

/**
 * The stages of the engine's `run` for a new environment with a console, in order: the same list
 * as `guidedRunStages(config)` of packages/ar-runtime-aws/scripts/setup-guided.mjs (the executor's
 * stages with `domain` first, `certificates` after `manifest` and the console stages after
 * `complete`). aws-guided-steps.test.ts compares the two, so they cannot drift apart.
 */
export const GUIDED_RUN_STAGES: readonly string[] = [
  'domain',
  'bootstrap',
  'foundation',
  'access',
  'endpoint',
  'access-bind',
  'prepare',
  'upload',
  'database',
  'initialize',
  'restore',
  'verify',
  'sp-prepare',
  'manifest',
  'certificates',
  'runtime-bind',
  'workload',
  'complete',
  'console-bind',
  'console-package',
  'console-upload',
  'console',
  'console-static',
  'console-dns',
  'console-ready',
];

/** A value from an engine file or result as text, or the fallback. */
export const plainText = (value: unknown, fallback: string): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;

// ---- where an environment stands ----------------------------------------------------------------

export interface GuidedProgress {
  run: string;
  console?: string;
  domain?: string;
  signingKeys: boolean;
  issueAdmin: boolean;
  enrolled: boolean;
  closed: boolean;
  finalized: string;
  /** What the environment was (or is being) finalized with; absent before, or on an older engine. */
  writes?: AwsGuidedWrites;
  /** The write set chosen when the environment was configured (saved by the engine), if any. */
  requestedWrites?: AwsGuidedWrites;
  /** The stage an unfinished `run` stopped at (the engine's `stage`), when it says. */
  stage?: string;
  /** The address the first setup link was issued for (newer engines record it). */
  adminEmail?: string;
}

const PROGRESS_STAGE = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** The engine's `status` result as progress. */
export function readGuidedProgress(value: Record<string, unknown>): GuidedProgress {
  const steps = (value.steps ?? {}) as Record<string, unknown>;
  const text = (item: unknown) => (typeof item === 'string' ? item : undefined);
  const stage = text(value.stage);
  const adminEmail = text(value.adminEmail);
  return {
    ...(stage && PROGRESS_STAGE.test(stage) ? { stage } : {}),
    ...(adminEmail && adminEmail.length <= 254 && GUIDED_EMAIL.test(adminEmail)
      ? { adminEmail }
      : {}),
    run: text(steps.run) ?? 'absent',
    console: text(steps.console),
    domain: text(steps.domain),
    signingKeys: steps.signingKeys === true,
    issueAdmin: steps.issueAdmin === true,
    enrolled: steps.enrolled === true,
    closed: steps.closed === true,
    finalized: text(steps.finalized) ?? 'absent',
    ...(AWS_GUIDED_WRITES.includes(value.writes as AwsGuidedWrites)
      ? { writes: value.writes as AwsGuidedWrites }
      : {}),
    ...(AWS_GUIDED_WRITES.includes(value.requestedWrites as AwsGuidedWrites)
      ? { requestedWrites: value.requestedWrites as AwsGuidedWrites }
      : {}),
  };
}

/** The AWS resources (and the console, when the environment has one) are complete. */
export const isInfrastructureDone = (progress: GuidedProgress): boolean =>
  progress.run === 'complete' &&
  (progress.console === undefined || progress.console === 'complete');

export type GuidedRemainingStep =
  | 'infrastructure'
  | 'signing-keys'
  | 'enrolment'
  | 'close-admin'
  | 'finalize';

/** The steps still to do, in order, for the progress read once at the start. */
export function guidedRemainingSteps(progress: GuidedProgress): GuidedRemainingStep[] {
  const steps: GuidedRemainingStep[] = [];
  if (!isInfrastructureDone(progress)) steps.push('infrastructure');
  if (!progress.signingKeys) steps.push('signing-keys');
  if (progress.finalized !== 'complete') {
    if (!progress.enrolled && !progress.closed) steps.push('enrolment');
    if (!progress.closed) steps.push('close-admin');
    steps.push('finalize');
  }
  return steps;
}

/** The progress once the infrastructure step finished (without reading `status` again). */
export const afterInfrastructure = (progress: GuidedProgress): GuidedProgress => ({
  ...progress,
  run: 'complete',
  console: progress.console ? 'complete' : undefined,
});

/** A finalize already started keeps the writes it started with. */
/**
 * The write set finalize runs with: one already started, else the one asked for now, else the one
 * saved when the environment was configured, else the default (the engine's own order).
 */
export const resolveFinalizeWrites = (
  progress: GuidedProgress,
  requested?: AwsGuidedWrites
): AwsGuidedWrites =>
  progress.writes ?? requested ?? progress.requestedWrites ?? DEFAULT_GUIDED_WRITES;

// ---- engine arguments and answers ---------------------------------------------------------------

export const deriveArguments = (profile: string, region?: string, consoleHost?: string) => [
  '--bootstrap-profile',
  profile,
  ...(region ? ['--region', region] : []),
  ...(consoleHost ? ['--console-host', consoleHost] : []),
];

export type GuidedDns = 'route53' | 'manual' | 'unknown';

/** What `derive --console-host` says about DNS (older engines omit it). */
export function guidedDnsFacts(dnsInfo: Record<string, unknown>): {
  dns: GuidedDns;
  zone?: string;
} {
  const zone = (dnsInfo.hostedZone ?? {}) as Record<string, unknown>;
  return {
    dns: dnsInfo.dns === 'automatic' ? 'route53' : dnsInfo.dns === 'manual' ? 'manual' : 'unknown',
    ...(dnsInfo.dns === 'automatic' && typeof zone.name === 'string' ? { zone: zone.name } : {}),
  };
}

export interface GuidedAnswersInput {
  name: string;
  region: string;
  profile: string;
  host: string;
  layer: number;
  database: AwsGuidedDatabase;
  caPath: string;
}

/** The public answers `configure` reads (no secret is ever part of them). */
export const buildGuidedAnswers = (input: GuidedAnswersInput) => ({
  name: input.name,
  region: input.region,
  bootstrapProfile: input.profile,
  consoleOrigin: `https://${input.host}`,
  webAdapterLayerVersion: input.layer,
  database: input.database,
  caBundlePath: input.caPath,
});

/**
 * The workspace builds the engine's packaging expects (the same two commands as the
 * `package:admin-console` script of packages/ar-runtime-aws). Done once, before the plan is
 * pinned: rebuilding after that would change the pinned inputs.
 */
export const GUIDED_BUILD_STEPS: readonly {
  id: 'runtime' | 'console';
  textKey: string;
  command: string;
  args: readonly string[];
}[] = [
  {
    id: 'runtime',
    textKey: 'awsGuided.build.runtime',
    command: 'pnpm',
    args: ['-w', 'exec', 'turbo', 'run', 'build', '--filter=@authrim/ar-runtime-aws^...'],
  },
  {
    id: 'console',
    textKey: 'awsGuided.build.console',
    command: 'pnpm',
    args: ['--filter', '@authrim/ar-admin-console', 'run', 'build:node'],
  },
];

// ---- certificates and DNS -----------------------------------------------------------------------

export interface GuidedRecord {
  name: string;
  type: string;
  value: string;
}

/** The records the engine lists, as rows (an alias target is shown as its value). */
export function recordRows(records: unknown): GuidedRecord[] {
  if (!Array.isArray(records)) return [];
  const rows: GuidedRecord[] = [];
  for (const item of records as Record<string, unknown>[]) {
    const value = typeof item.value === 'string' ? item.value : item.alias;
    if (typeof item.name === 'string' && typeof item.type === 'string' && typeof value === 'string')
      rows.push({ name: item.name, type: item.type, value });
  }
  return rows;
}

/** Both certificates of a `domain` / `domain-status` result are issued. */
export const certificatesIssued = (value: Record<string, unknown>): boolean =>
  Object.values((value.certificates ?? {}) as Record<string, unknown>).every(
    (status) => status === 'ISSUED'
  );

/** Manual DNS: the certificate records are not listed yet, so `domain` is asked again. */
export const shouldAskForRecordsAgain = (
  described: Record<string, unknown>,
  attempt: number
): boolean =>
  recordRows(described.records).length === 0 &&
  !certificatesIssued(described) &&
  attempt < DOMAIN_RECORD_ATTEMPTS;

/** Manual DNS, once the distribution exists: the record that makes the host reach it. */
export const hostRecordRows = (described: Record<string, unknown>, host: string): GuidedRecord[] =>
  recordRows(described.records).filter((row) => row.name === host);

// ---- the first administrator --------------------------------------------------------------------

export interface GuidedAdminState {
  enrolled: boolean;
  /** A link is still open (it may have expired by the clock). */
  pending: boolean;
  /** Its expiry (epoch ms), when the engine says. */
  expiresAt?: number;
}

export function readAdminState(value: Record<string, unknown>): GuidedAdminState {
  return {
    enrolled: value.enrolled === true,
    pending: value.pendingToken === true,
    ...(typeof value.pendingExpiresAt === 'number' ? { expiresAt: value.pendingExpiresAt } : {}),
  };
}

/** The issued link and its expiry, or undefined when the engine's answer is not usable. */
export function readIssuedLink(
  value: Record<string, unknown>
): { setupUrl: string; expiresAt: number } | undefined {
  const expiresAt = Number(value.expiresAt);
  if (typeof value.setupUrl !== 'string' || !Number.isFinite(expiresAt)) return undefined;
  return { setupUrl: value.setupUrl, expiresAt };
}

// ---- the summary before anything is created ----------------------------------------------------

export interface GuidedFacts {
  account: string;
  region: string;
  principal?: string;
  host: string;
  database: AwsGuidedDatabase;
  layer: number;
  caPath: string;
  caDigest: string;
  email?: string;
  dns: GuidedDns;
  /** The Route 53 zone the records go into, when DNS is automatic and the engine says which. */
  zone?: string;
  stacks: string[];
  /** The write set chosen for the end (absent: the default). */
  writes?: AwsGuidedWrites;
}

/** The facts of a configured environment from its saved files (the CA digest is the caller's). */
export function savedGuidedFacts(
  answers: Record<string, unknown>,
  config: Record<string, unknown>,
  progress: GuidedProgress,
  email?: string
): Omit<GuidedFacts, 'caDigest'> {
  const target = (config.target ?? {}) as Record<string, unknown>;
  return {
    account: plainText(target.accountId, '?'),
    region: plainText(target.region ?? answers.region, '?'),
    host: plainText(answers.consoleOrigin, '?').replace(/^https:\/\//u, ''),
    database: answers.database === 'aurora-postgresql' ? 'aurora-postgresql' : 'postgresql',
    layer: Number(answers.webAdapterLayerVersion) || 0,
    caPath: plainText(answers.caBundlePath, '?'),
    email,
    dns:
      progress.domain === 'manual' || progress.domain === 'route53' ? progress.domain : 'unknown',
    stacks: Object.values((config.stacks ?? {}) as Record<string, { name?: unknown }>)
      .map((stack) => stack?.name)
      .filter((name): name is string => typeof name === 'string'),
    // What finalize runs (or ran) with, by the same rule as the run.
    writes: resolveFinalizeWrites(progress),
  };
}

/** One translatable line: `paramKeys` are parameters that are themselves translation keys. */
export interface GuidedText {
  key: string;
  params?: Record<string, string | number>;
  paramKeys?: Record<string, string>;
}

export function translateGuidedText(
  item: GuidedText,
  translate: (key: string, params?: Record<string, string | number>) => string
): string {
  const nested = Object.fromEntries(
    Object.entries(item.paramKeys ?? {}).map(([name, key]) => [name, translate(key)])
  );
  const params = { ...item.params, ...nested };
  return Object.keys(params).length > 0 ? translate(item.key, params) : translate(item.key);
}

/** The lines of "What will be created". */
export function guidedSummaryItems(facts: GuidedFacts, name: string): GuidedText[] {
  return [
    { key: 'awsGuided.summary.account', params: { account: facts.account, region: facts.region } },
    ...(facts.principal
      ? [{ key: 'awsGuided.summary.principal', params: { principal: facts.principal } }]
      : []),
    { key: 'awsGuided.summary.name', params: { name } },
    facts.stacks.length > 0
      ? { key: 'awsGuided.summary.stacks', params: { stacks: facts.stacks.join(', ') } }
      : { key: 'awsGuided.summary.stacksGeneric' },
    {
      key: 'awsGuided.summary.database',
      paramKeys: {
        database:
          facts.database === 'aurora-postgresql'
            ? 'awsGuided.database.aurora'
            : 'awsGuided.database.rds',
      },
    },
    { key: 'awsGuided.summary.console', params: { url: `https://${facts.host}` } },
    facts.dns === 'route53' && facts.zone
      ? { key: 'awsGuided.summary.dnsAutomatic', params: { zone: facts.zone } }
      : {
          key:
            facts.dns === 'manual'
              ? 'awsGuided.summary.dnsManual'
              : facts.dns === 'route53'
                ? 'awsGuided.summary.dnsAuto'
                : 'awsGuided.summary.dnsUnknown',
        },
    { key: 'awsGuided.summary.layer', params: { layer: facts.layer } },
    { key: 'awsGuided.summary.ca', params: { path: facts.caPath, digest: facts.caDigest } },
    ...(facts.email ? [{ key: 'awsGuided.summary.email', params: { email: facts.email } }] : []),
    { key: 'awsGuided.summary.identities' },
  ];
}

/**
 * One row of the web wizard's "What will be created" table: a label key and either a plain value
 * or a value key (with its parameters). `code` marks a path or digest, shown in monospace.
 */
export interface GuidedSummaryRow {
  label: string;
  value?: string;
  valueKey?: string;
  valueParams?: Record<string, string | number>;
  code?: boolean;
}

export interface GuidedSummaryTable {
  rows: GuidedSummaryRow[];
  /** The sentence shown below the table. */
  note: string;
}

/** The same facts as guidedSummaryItems, as label / value rows for the web wizard. */
export function guidedSummaryTable(facts: GuidedFacts, name: string): GuidedSummaryTable {
  const dns: Pick<GuidedSummaryRow, 'valueKey' | 'valueParams'> =
    facts.dns === 'route53' && facts.zone
      ? { valueKey: 'awsWeb.summary.dns.automatic', valueParams: { zone: facts.zone } }
      : {
          valueKey:
            facts.dns === 'manual'
              ? 'awsWeb.summary.dns.manual'
              : facts.dns === 'route53'
                ? 'awsWeb.summary.dns.auto'
                : 'awsWeb.summary.dns.unknown',
        };
  return {
    rows: [
      { label: 'awsWeb.summary.account', value: facts.account, code: true },
      { label: 'awsWeb.summary.region', value: facts.region, code: true },
      ...(facts.principal
        ? [{ label: 'awsWeb.summary.principal', value: facts.principal, code: true }]
        : []),
      { label: 'awsWeb.summary.name', value: name },
      facts.stacks.length > 0
        ? { label: 'awsWeb.summary.stacks', value: facts.stacks.join(', ') }
        : { label: 'awsWeb.summary.stacks', valueKey: 'awsWeb.summary.stacksGeneric' },
      {
        label: 'awsWeb.summary.database',
        valueKey:
          facts.database === 'aurora-postgresql'
            ? 'awsGuided.database.aurora'
            : 'awsGuided.database.rds',
      },
      { label: 'awsWeb.summary.console', value: `https://${facts.host}` },
      { label: 'awsWeb.summary.dns', ...dns },
      { label: 'awsWeb.summary.layer', value: String(facts.layer) },
      { label: 'awsWeb.summary.caPath', value: facts.caPath, code: true },
      { label: 'awsWeb.summary.caDigest', value: facts.caDigest, code: true },
      ...(facts.email ? [{ label: 'awsWeb.summary.email', value: facts.email }] : []),
      // The write set the web wizard finalizes a new environment with (the default unless chosen).
      {
        label: 'awsWeb.summary.writes',
        valueKey: `awsGuided.final.writes.${facts.writes ?? DEFAULT_GUIDED_WRITES}`,
      },
    ],
    note: 'awsGuided.summary.identities',
  };
}
