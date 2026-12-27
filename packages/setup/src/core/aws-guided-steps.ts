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
  | 'tenants'
  | 'users'
  | 'clients'
  | 'directory'
  | 'administration'
  | 'settings'
  | 'none';
export type AwsGuidedDatabase = 'postgresql' | 'aurora-postgresql';

export const AWS_GUIDED_WRITES: readonly AwsGuidedWrites[] = [
  'tenants',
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
/**
 * The RDS PostgreSQL classes the wizard offers, each with the requests it serves at the same time.
 * The engine derives the numbers (setup-capacity.mjs); aws-guided-steps.test.ts keeps these equal.
 */
export const AWS_GUIDED_DATABASE_CLASSES = {
  'db.t4g.micro': 3,
  'db.t4g.small': 11,
  'db.t4g.medium': 26,
  'db.t4g.large': 57,
} as const;
export type AwsGuidedDatabaseClass = keyof typeof AWS_GUIDED_DATABASE_CLASSES;
export const DEFAULT_GUIDED_DATABASE_CLASS: AwsGuidedDatabaseClass = 'db.t4g.small';
export const isGuidedDatabaseClass = (value: unknown): value is AwsGuidedDatabaseClass =>
  typeof value === 'string' && Object.hasOwn(AWS_GUIDED_DATABASE_CLASSES, value);

/** What a sized environment gets, as the engine's `status` reports it. */
export interface GuidedCapacity {
  databaseClass: AwsGuidedDatabaseClass;
  servingConcurrency: number;
  apiRateLimit: number;
  apiBurstLimit: number;
  uiConcurrency: number;
}

export function guidedCapacity(databaseClass: AwsGuidedDatabaseClass): GuidedCapacity {
  const n: number = AWS_GUIDED_DATABASE_CLASSES[databaseClass];
  return {
    databaseClass,
    servingConcurrency: n,
    apiRateLimit: 2 * n,
    apiBurstLimit: Math.max(10, 2 * n),
    uiConcurrency: Math.min(20, Math.max(5, 2 * n)),
  };
}

/** The numbers of a sizing as the parameters of its one-line text. */
export const guidedCapacityParams = (capacity: GuidedCapacity) => ({
  databaseClass: capacity.databaseClass,
  n: capacity.servingConcurrency,
  rate: capacity.apiRateLimit,
  burst: capacity.apiBurstLimit,
  ui: capacity.uiConcurrency,
});

/** What `finalize` enables when nothing else was chosen (the CLI's default for `--writes`). */
export const DEFAULT_GUIDED_WRITES: AwsGuidedWrites = 'tenants';
/** The write sets the web wizard offers a new environment (the CLI's `--writes` takes them all). */
export const AWS_WEB_GUIDED_WRITES: readonly AwsGuidedWrites[] = ['clients', 'users', 'tenants'];

/**
 * The pinned default of the Lambda Web Adapter arm64 layer version the console runs on: the version
 * the project's real-AWS console trial used. `--web-adapter-layer-version` overrides it.
 */
export const DEFAULT_WEB_ADAPTER_LAYER_VERSION = 30;

// Same rule as the engine's ENVIRONMENT_NAME (setup-execution-plan.mjs): the endings below are the
// suffixes of this environment's own stack names, so a name ending in one would collide with
// another environment's stacks.
export const GUIDED_ENVIRONMENT_NAME =
  /^(?!.*(?:-bootstrap|-bootstrap-aurora|-bootstrap-kms|-bootstrap-task|-access|-db|-workload|-console|-console-roles|-edge|-tenant-edge|-login|-login-roles|-templates|-relay)$)[a-z][a-z0-9-]{0,27}$/u;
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
  // `adopt-source` found a difference it may not adopt (anything but the source digest and
  // templates no stage has used).
  adoptionRefused: ['aws_setup_guided_adoption_inputs_changed'],
  consoleBuild: [CONSOLE_BUILD_MISSING, 'aws_setup_guided_console_start_missing'],
  // `configure` builds the login UI itself, with the environment's values.
  loginUiBuild: [
    'aws_setup_guided_login_ui_build_missing',
    'aws_setup_guided_login_ui_build_failed',
    'aws_setup_guided_login_ui_env_file_present',
    'aws_setup_guided_login_ui_build_values_missing',
    'aws_setup_guided_login_ui_start_missing',
  ],
  dnsConflict: ['aws_setup_guided_domain_record_conflict'],
  // A secret of the name the setup would create exists, and this setup did not write it.
  secretConflict: [
    'aws_setup_guided_input_secret_conflict',
    'aws_setup_guided_origin_verify_secret_conflict',
    'aws_setup_guided_login_ui_secret_conflict',
  ],
  // Another run of this checkout is packaging the console or the login UI.
  packageBuildLocked: ['aws_setup_guided_package_build_locked'],
  packageBuildLockStale: ['aws_setup_guided_package_build_lock_stale'],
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
  hostLayout: ['aws_setup_guided_multi_tenant_unsupported'],
  predatesOidc: ['aws_setup_guided_environment_predates_oidc'],
  predatesTemplateStore: ['aws_setup_environment_predates_template_store'],
  predatesEgressRelay: ['aws_setup_environment_predates_egress_relay'],
  // The finished environment's hosts answer some address other than the route list declares.
  addressMismatch: ['aws_setup_guided_address_mismatch'],
};

/**
 * The sign-in side's refusals while it is being prepared and enabled: the maintenance job's tenant
 * and signing-key codes and its readiness codes (every code of
 * packages/ar-runtime-aws/src/maintenance/tenant-action-codes.ts; aws-guided-steps.test.ts reads
 * that list). Each says the sign-in side is not ready; the console is not affected. Setup's own
 * refusals (`aws_kms_endpoint_required`, say) are not among them.
 */
const TENANT_CODE_PREFIXES = [
  'aws_tenant_',
  'aws_login_',
  'aws_external_',
  'aws_human_verification_',
  'aws_par_required_',
  'aws_event_',
  'aws_registration_',
  'aws_passkey_',
  'aws_runtime_schema_',
  'aws_region_shard_',
  'aws_signing_keys_',
];
const TENANT_CODES = [
  'token_family_id_invalid',
  'signing_keys_unavailable',
  'oidc_protocol_surface_invalid',
  'tenant_bootstrap_incomplete',
  'tenant_phase_unavailable',
  'aws_end_user_grants_invalid',
  'aws_end_user_grants_pii_invalid',
  'aws_end_user_grants_core_publication_invalid',
  'aws_end_user_grants_lookup_publication_invalid',
  'aws_end_user_grants_identity_mapping_reader_invalid',
  'aws_end_user_grants_identity_mapping_review_writer_invalid',
  'aws_settings_reader_grants_invalid',
  'aws_refresh_token_lifetime_unsupported',
];

/** Whether a code is one of the sign-in side's refusals (group `tenantNotReady`). */
export function isTenantNotReadyCode(code: string): boolean {
  if (!/^[a-z0-9_]{1,100}$/u.test(code)) return false;
  return (
    TENANT_CODES.includes(code) ||
    TENANT_CODE_PREFIXES.some((prefix) => code.startsWith(prefix) && code.length > prefix.length)
  );
}

/** The message group of a blocked code, or undefined for a code without its own message. */
export function guidedBlockedGroup(code: string): string | undefined {
  for (const [group, codes] of Object.entries(GUIDED_BLOCKED_GROUPS))
    if (codes.includes(code)) return group;
  if (isTenantNotReadyCode(code)) return 'tenantNotReady';
  return undefined;
}

/** A public address that did not answer as declared, as the engine lists it with its refusal. */
export interface GuidedAddressMismatch {
  url: string;
  expected: 'served' | 'refused';
  /** 0 when nothing answered. */
  statusCode: number;
  /** Not judged yet: the address the run was still waiting for when it ran out of time. */
  waiting?: true;
}

/** The message (`awsGuided.address.<name>`) that says what is wrong with an address. */
export function guidedAddressMessage(
  item: GuidedAddressMismatch
): 'served' | 'refused' | 'waiting' | 'noAnswer' {
  if (!item.waiting) return item.expected;
  return item.statusCode === 0 ? 'noAnswer' : 'waiting';
}

const PUBLIC_ADDRESS = /^https:\/\/[a-z0-9.-]{1,253}\/[A-Za-z0-9._/-]{0,200}$/u;

/** The well-formed entries of a refusal's `addresses` (empty for any other refusal). */
export function guidedAddressMismatches(value: unknown): GuidedAddressMismatch[] {
  if (!Array.isArray(value)) return [];
  const found: GuidedAddressMismatch[] = [];
  for (const item of value as (Record<string, unknown> | null)[]) {
    const { url, expected, statusCode, waiting } = item ?? {};
    if (
      typeof url === 'string' &&
      PUBLIC_ADDRESS.test(url) &&
      (expected === 'served' || expected === 'refused') &&
      Number.isInteger(statusCode)
    )
      found.push({
        url,
        expected,
        statusCode: statusCode as number,
        ...(waiting === true ? { waiting } : {}),
      });
  }
  return found;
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
    'aws_setup_guided_login_ui_package_changed',
    'aws_setup_guided_login_ui_static_mismatch',
    'aws_setup_guided_region_mismatch',
  ],
  answers: ['aws_setup_guided_domain_changed'],
  consoleBuild: [
    'aws_setup_guided_console_package_failed',
    'aws_setup_guided_console_package_invalid',
    'aws_setup_guided_console_start_build_failed',
    'aws_setup_guided_console_static_invalid',
  ],
  loginUiBuild: [
    'aws_setup_guided_login_ui_package_failed',
    'aws_setup_guided_login_ui_package_invalid',
    'aws_setup_guided_login_ui_start_build_failed',
    'aws_setup_guided_login_ui_static_invalid',
  ],
  unexpectedAws: [
    'aws_setup_guided_domain_response_invalid',
    'aws_setup_guided_console_output_invalid',
    'aws_setup_guided_identity_invalid',
    'aws_setup_guided_prefix_list_invalid',
    'aws_setup_guided_finalize_state_invalid',
    'aws_setup_guided_origin_verify_secret_source_invalid',
    'aws_setup_guided_login_ui_secret_source_invalid',
    'aws_setup_guided_input_secret_response_invalid',
    'aws_setup_guided_origin_verify_secret_response_invalid',
    'aws_setup_guided_login_ui_secret_response_invalid',
    'aws_setup_guided_tenant_status_invalid',
    'aws_setup_guided_tenant_response_invalid',
  ],
  localState: [
    'aws_setup_guided_record_invalid',
    'aws_setup_guided_directory_invalid',
    'aws_setup_guided_answers_invalid',
    'aws_setup_guided_name_invalid',
    'aws_setup_guided_tenant_token_family_invalid',
  ],
  internal: [
    'aws_setup_guided_arguments_invalid',
    'aws_setup_guided_stage_unknown',
    'aws_setup_guided_console_origin_invalid',
    'aws_setup_guided_console_not_planned',
    'aws_setup_guided_domain_not_prepared',
    'aws_setup_guided_input_secret_values_invalid',
    'aws_kms_endpoint_required',
  ],
};
/** Codes the engine builds with a variable ending (`console_output_missing_<output>`). */
export const GUIDED_WEB_BLOCKED_PREFIXES: readonly (readonly [string, string])[] = [
  ['aws_setup_guided_console_output_missing_', 'unexpectedAws'],
  // Every other refusal of `adopt-source`: the environment's files are not as setup left them.
  ['aws_setup_guided_adoption_', 'localState'],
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
 * stages with `domain` first, `certificates` after `manifest`, the console and host stages after
 * `complete`, and the sign-in side's stages last). aws-guided-steps.test.ts compares the two, so
 * they cannot drift apart.
 */
export const GUIDED_RUN_STAGES: readonly string[] = [
  'domain',
  'templates',
  'bootstrap',
  'foundation',
  'access',
  'endpoint',
  'access-bind',
  'prepare',
  'upload',
  'relay',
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
];

/** The last stage of the console part: the infrastructure step runs `run` up to here. */
export const GUIDED_CONSOLE_READY_STAGE = 'console-ready';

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
  /** The sign-in side, prepared after the console: absent, inProgress, blocked or complete. */
  tenant?: string;
  /** How the environment is sized; absent for one on the template defaults. */
  capacity?: GuidedCapacity;
}

/** The engine's sizing, when every value of it is well formed. */
function readGuidedCapacity(value: unknown): GuidedCapacity | undefined {
  const item = (value ?? {}) as Record<string, unknown>;
  const { databaseClass, servingConcurrency, apiRateLimit, apiBurstLimit, uiConcurrency } = item;
  const numbers = [servingConcurrency, apiRateLimit, apiBurstLimit, uiConcurrency];
  if (!isGuidedDatabaseClass(databaseClass) || !numbers.every((n) => Number.isSafeInteger(n)))
    return undefined;
  return {
    databaseClass,
    servingConcurrency: servingConcurrency as number,
    apiRateLimit: apiRateLimit as number,
    apiBurstLimit: apiBurstLimit as number,
    uiConcurrency: uiConcurrency as number,
  };
}

const PROGRESS_STAGE = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** The engine's `status` result as progress. */
export function readGuidedProgress(value: Record<string, unknown>): GuidedProgress {
  const steps = (value.steps ?? {}) as Record<string, unknown>;
  const text = (item: unknown) => (typeof item === 'string' ? item : undefined);
  const stage = text(value.stage);
  const adminEmail = text(value.adminEmail);
  const capacity = readGuidedCapacity(value.capacity);
  return {
    ...(capacity ? { capacity } : {}),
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
    ...(text(steps.tenant) ? { tenant: text(steps.tenant) } : {}),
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
  | 'finalize'
  | 'tenant';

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
  // Last: the sign-in side never holds back the administrator steps.
  if (progress.tenant !== 'complete') steps.push('tenant');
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

/**
 * The login host is left out only when it is the engine's default: the issuer host, itself the
 * console host when not given.
 */
export const deriveArguments = (
  profile: string,
  region?: string,
  consoleHost?: string,
  hosts: { issuerHost?: string; loginHost?: string } = {}
) => [
  '--bootstrap-profile',
  profile,
  ...(region ? ['--region', region] : []),
  ...(consoleHost ? ['--console-host', consoleHost] : []),
  ...(consoleHost && hosts.issuerHost && hosts.issuerHost !== consoleHost
    ? ['--issuer-host', hosts.issuerHost]
    : []),
  ...(consoleHost &&
  hosts.loginHost &&
  (hosts.loginHost !== consoleHost || (hosts.issuerHost || consoleHost) !== consoleHost)
    ? ['--login-host', hosts.loginHost]
    : []),
];

// ---- the public hosts -------------------------------------------------------------------------

/** The three public hosts: the console (admin), the issuer and the login UI. */
export interface GuidedHosts {
  consoleHost: string;
  issuerHost: string;
  loginHost: string;
}

/** The hosts with their defaults: the issuer on the console host, the login UI on the issuer's. */
export function resolveGuidedHosts(input: {
  host: string;
  issuerHost?: string;
  loginHost?: string;
}): GuidedHosts {
  const issuerHost = input.issuerHost || input.host;
  return { consoleHost: input.host, issuerHost, loginHost: input.loginHost || issuerHost };
}

/** One distinct host of a layout with its roles (sorted, as the engine lists them). */
export function guidedHostRoles(hosts: GuidedHosts): { host: string; roles: string[] }[] {
  const roles = new Map<string, Set<string>>();
  for (const [host, role] of [
    [hosts.consoleHost, 'admin'],
    [hosts.issuerHost, 'issuer'],
    [hosts.loginHost, 'login'],
  ] as const) {
    if (!roles.has(host)) roles.set(host, new Set());
    roles.get(host)?.add(role);
  }
  return [...roles].map(([host, set]) => ({ host, roles: [...set].sort() }));
}

/** The hosts of a saved answers file (the defaults when an older file has none). */
export function savedGuidedHosts(answers: Record<string, unknown>): GuidedHosts {
  const host = (origin: unknown) =>
    typeof origin === 'string' ? origin.replace(/^https:\/\//u, '') : undefined;
  return resolveGuidedHosts({
    host: host(answers.consoleOrigin) ?? '?',
    issuerHost: host(answers.issuerOrigin),
    loginHost: host(answers.loginUiOrigin),
  });
}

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
  /** The issuer host (default: the console host). */
  issuerHost?: string;
  /** The login UI host (default: the issuer host). */
  loginHost?: string;
  layer: number;
  database: AwsGuidedDatabase;
  /** The RDS class (`postgresql` only); absent leaves it to the engine. */
  databaseClass?: AwsGuidedDatabaseClass;
  caPath: string;
  /** Opt-in Amazon SES sender address; absent keeps outbound email disabled (`0` extra USD/day). */
  sesFromAddress?: string;
  sesFromName?: string;
}

/** The public answers `configure` reads (no secret is ever part of them). */
export const buildGuidedAnswers = (input: GuidedAnswersInput) => {
  const hosts = resolveGuidedHosts(input);
  return {
    name: input.name,
    region: input.region,
    bootstrapProfile: input.profile,
    consoleOrigin: `https://${hosts.consoleHost}`,
    issuerOrigin: `https://${hosts.issuerHost}`,
    loginUiOrigin: `https://${hosts.loginHost}`,
    webAdapterLayerVersion: input.layer,
    database: input.database,
    ...(input.database === 'postgresql' && input.databaseClass
      ? { databaseClass: input.databaseClass }
      : {}),
    caBundlePath: input.caPath,
    ...(input.sesFromAddress
      ? {
          email: {
            provider: 'ses' as const,
            fromAddress: input.sesFromAddress,
            ...(input.sesFromName ? { fromName: input.sesFromName } : {}),
          },
        }
      : {}),
  };
};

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

/** One host of a `domain` / `domain-status` result (the engine's `hosts` list). */
export interface GuidedHostEntry {
  host: string;
  roles: string[];
  mode?: string;
  certificates: Record<string, unknown>;
  records: unknown;
  distribution?: string;
  pending?: string;
}

/** The `hosts` list of a `domain` / `domain-status` result (empty from an older engine). */
export function guidedHostEntries(value: Record<string, unknown>): GuidedHostEntry[] {
  if (!Array.isArray(value.hosts)) return [];
  const entries: GuidedHostEntry[] = [];
  for (const item of value.hosts as Record<string, unknown>[]) {
    if (!item || typeof item.host !== 'string' || !GUIDED_HOST.test(item.host)) continue;
    entries.push({
      host: item.host,
      roles: Array.isArray(item.roles)
        ? item.roles.filter((role): role is string => typeof role === 'string')
        : [],
      ...(typeof item.mode === 'string' ? { mode: item.mode } : {}),
      certificates: (item.certificates ?? {}) as Record<string, unknown>,
      records: item.records,
      ...(typeof item.distribution === 'string' ? { distribution: item.distribution } : {}),
      ...(typeof item.pending === 'string' ? { pending: item.pending } : {}),
    });
  }
  return entries;
}

const everyIssued = (certificates: unknown): boolean =>
  Object.values((certificates ?? {}) as Record<string, unknown>).every(
    (status) => status === 'ISSUED'
  );

/** Every certificate of a `domain` / `domain-status` result is issued, on every host. */
export const certificatesIssued = (value: Record<string, unknown>): boolean =>
  everyIssued(value.certificates) &&
  guidedHostEntries(value).every((entry) => everyIssued(entry.certificates));

/**
 * The hosts whose DNS records the user creates: the `hosts` entries in manual mode, or, from an
 * older engine without `hosts`, the console host when the whole result is manual.
 */
export function guidedManualHosts(value: Record<string, unknown>): string[] {
  const entries = guidedHostEntries(value);
  if (entries.length > 0)
    return entries.filter((entry) => entry.mode === 'manual').map((entry) => entry.host);
  return value.status === 'manual' && typeof value.host === 'string' ? [value.host] : [];
}

/**
 * The records to show in manual mode, each once: every manual host's (a newer engine lists them
 * per host in `hosts`), or the top-level records of an older engine.
 */
export function manualRecordRows(value: Record<string, unknown>): GuidedRecord[] {
  const entries = guidedHostEntries(value);
  const sources =
    entries.length > 0
      ? entries.filter((entry) => entry.mode === 'manual').map((entry) => entry.records)
      : [value.records];
  const rows: GuidedRecord[] = [];
  const seen = new Set<string>();
  for (const source of sources)
    for (const row of recordRows(source)) {
      const key = `${row.name}|${row.type}|${row.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
  return rows;
}

/** Manual DNS: the certificate records are not listed yet, so `domain` is asked again. */
export const shouldAskForRecordsAgain = (
  described: Record<string, unknown>,
  attempt: number
): boolean =>
  manualRecordRows(described).length === 0 &&
  !certificatesIssued(described) &&
  attempt < DOMAIN_RECORD_ATTEMPTS;

/**
 * Manual DNS, once a distribution exists: the records that make each host reach it (one host, or
 * several).
 */
export const hostRecordRows = (
  described: Record<string, unknown>,
  host: string | readonly string[]
): GuidedRecord[] => {
  const hosts = typeof host === 'string' ? [host] : host;
  return manualRecordRows(described).filter((row) =>
    hosts.some((item) => row.name === item || row.name === `*.${item}`)
  );
};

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
  /** The issuer host, when it is not the console host. */
  issuerHost?: string;
  /** The login UI host, when it is not the issuer host. */
  loginHost?: string;
  database: AwsGuidedDatabase;
  /** The RDS class of a sized environment (absent: Aurora, or the template defaults). */
  databaseClass?: AwsGuidedDatabaseClass;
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
  const hosts = savedGuidedHosts(answers);
  const stacks = (config.stacks ?? {}) as Record<string, { parameters?: Record<string, unknown> }>;
  const databaseClass = stacks.foundation?.parameters?.DatabaseInstanceClass;
  return {
    ...(isGuidedDatabaseClass(databaseClass) ? { databaseClass } : {}),
    account: plainText(target.accountId, '?'),
    region: plainText(target.region ?? answers.region, '?'),
    host: hosts.consoleHost,
    ...factHosts(hosts),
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

/** The facts' optional host fields: only the hosts that differ from their default. */
export function factHosts(hosts: GuidedHosts): Pick<GuidedFacts, 'issuerHost' | 'loginHost'> {
  return {
    ...(hosts.issuerHost !== hosts.consoleHost ? { issuerHost: hosts.issuerHost } : {}),
    ...(hosts.loginHost !== hosts.issuerHost ? { loginHost: hosts.loginHost } : {}),
  };
}

/** The issuer and login hosts of the facts, their defaults filled in. */
const factLayout = (facts: GuidedFacts) => {
  const issuer = facts.issuerHost ?? facts.host;
  return { issuer, login: facts.loginHost ?? issuer };
};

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
    ...(facts.databaseClass
      ? [
          {
            key: 'awsGuided.summary.capacity',
            params: guidedCapacityParams(guidedCapacity(facts.databaseClass)),
          },
        ]
      : []),
    { key: 'awsGuided.summary.console', params: { url: `https://${facts.host}` } },
    { key: 'awsGuided.summary.issuer', params: { url: `https://${factLayout(facts).issuer}` } },
    { key: 'awsGuided.summary.login', params: { url: `https://${factLayout(facts).login}` } },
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
      ...(facts.databaseClass
        ? [
            {
              label: 'awsWeb.summary.capacity',
              valueKey: 'awsWeb.summary.capacityValue',
              valueParams: guidedCapacityParams(guidedCapacity(facts.databaseClass)),
            },
          ]
        : []),
      { label: 'awsWeb.summary.console', value: `https://${facts.host}` },
      { label: 'awsWeb.summary.issuer', value: `https://${factLayout(facts).issuer}` },
      { label: 'awsWeb.summary.login', value: `https://${factLayout(facts).login}` },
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
