/**
 * The setup session for `AUTHRIM_CLOUDFLARE_CLI=cf`.
 *
 * cf never prints its OAuth token, but setup makes many REST calls with its own Bearer header and
 * still runs Wrangler for deploys. So, in cf mode, setup mints a short-lived account API token
 * from the operator's cf OAuth profile when a command starts and puts it in
 * `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`. From there the existing token mode (the one CI
 * uses) runs unchanged: `getCloudflareApiToken` prefers the env token, `checkAuth` verifies it,
 * and Wrangler children inherit it.
 *
 * - A token the operator set in `CLOUDFLARE_API_TOKEN` always wins; no session is minted then.
 * - The session token expires after `SESSION_TTL_MS` and is deleted when the command ends, also
 *   when it ends with `process.exit` or an uncaught error (`registerCfSessionExitRelease`). A run
 *   killed outright is cleaned up by the next one (by name), so a leftover lives at most until
 *   expiry.
 * - The token value is read only from cf's JSON stdout and never logged or put on argv.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CF_VERSION,
  CfCliError,
  cfChildEnv,
  cfInstalled,
  cloudflareCli,
  nodeSupportsCf,
  resolveCfEntry,
  runCf,
  runCfJson,
  type CfRunOptions,
} from './cf-cli.js';

export const CF_PROFILE_ENV = 'AUTHRIM_CF_PROFILE';
export const DEFAULT_CF_PROFILE = 'authrim-setup';
export const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
/** A session with less time left than this is replaced before long work starts. */
export const SESSION_REFRESH_MARGIN_MS = 2 * 60 * 60 * 1000;
const SESSION_NAME_PREFIX = 'authrim-setup-session';
const TOKEN_LIST_PAGE_SIZE = 50;
const TOKEN_LIST_MAX_PAGES = 40;

/** The cf OAuth scope that lets the profile create account-owned API tokens. */
export const TOKEN_CREATE_SCOPE = 'account_api_tokens:create';

/**
 * Account permissions of the session token (on the selected account). None of the API token
 * groups: Cloudflare does not let an OAuth session grant them to a token it creates. Token reads
 * and management go through the profile itself (`cfProfileTokenOps`).
 */
export const SESSION_ACCOUNT_PERMISSIONS = [
  'Account Settings Read',
  'Workers Scripts Write',
  'Workers KV Storage Write',
  'Workers R2 Storage Write',
  'Workers R2 Data Catalog Write',
  'D1 Write',
  'Queues Write',
  'Pages Write',
  'Pipelines Write',
  'Workers Observability Write',
  'Email Sending Write',
] as const;

/** Zone permissions of the session token (every zone of the selected account). */
export const SESSION_ZONE_PERMISSIONS = [
  'Zone Read',
  'Zone Settings Read',
  'DNS Write',
  'Workers Routes Write',
  'SSL and Certificates Write',
] as const;

const ACCOUNT_SCOPE = 'com.cloudflare.api.account';
const ZONE_SCOPE = 'com.cloudflare.api.account.zone';

export class CfSessionError extends Error {
  readonly code:
    | 'cf_not_logged_in'
    | 'cf_account_ambiguous'
    | 'cf_account_not_found'
    | 'cf_token_scope_missing'
    | 'cf_permission_groups_missing'
    | 'cf_session_token_invalid';

  constructor(code: CfSessionError['code'], message: string) {
    super(message);
    this.name = 'CfSessionError';
    this.code = code;
  }
}

export interface CfIdentity {
  authenticated: boolean;
  email?: string;
  accounts: { id: string; name?: string }[];
  scopes: string[];
}

export interface CfSessionDependencies {
  runCfJson: typeof runCfJson;
  runCf: typeof runCf;
  now: () => number;
  randomSuffix: () => string;
  /** Runs `run` after `delayMs` without keeping the process alive; returns a cancel function. */
  schedule?: (run: () => void, delayMs: number) => () => void;
  /**
   * Runs cf synchronously as the profile (the process `exit` handler cannot await). Returns its
   * stdout when it exits with 0, else null.
   */
  runCfSync?: (
    args: readonly string[],
    options: { accountId: string; timeoutMs: number }
  ) => string | null;
  /** Blocks for `ms` (the `exit` handler's wait before listing again). */
  sleepSync?: (ms: number) => void;
  /**
   * Whether a new session token's permissions are in effect yet. Cloudflare verifies a new token
   * at once but applies its permissions a few seconds later (401 until then). Omitted: not checked.
   */
  tokenEffective?: (token: string, accountId: string) => Promise<boolean>;
  sleep?: (delayMs: number) => Promise<void>;
}

/** Waits between checks of a new session token (about 30 s in all). */
export const SESSION_EFFECTIVE_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000] as const;

/** A read the session token's `D1 Write` allows: 200 once its permissions are in effect. */
export async function sessionTokenEffective(
  token: string,
  accountId: string,
  fetcher: typeof fetch = fetch
): Promise<boolean> {
  try {
    // 10 is the smallest page size the D1 list documents.
    const response = await fetcher(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database?per_page=10`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }
    );
    return response.ok;
  } catch {
    return false;
  }
}

function scheduleUnref(run: () => void, delayMs: number): () => void {
  const timer = setTimeout(run, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

const defaultDependencies: CfSessionDependencies = {
  runCfJson,
  runCf,
  now: () => Date.now(),
  randomSuffix: () => randomBytes(4).toString('hex'),
  tokenEffective: (token, accountId) => sessionTokenEffective(token, accountId),
  sleep: (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
};

/** Waits until `token` can be used; deletes it and throws when it never becomes usable. */
async function awaitSessionTokenEffective(
  token: CfSessionToken,
  env: NodeJS.ProcessEnv,
  deps: CfSessionDependencies
): Promise<void> {
  const effective = deps.tokenEffective;
  if (!effective) return;
  const sleep = deps.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  for (let attempt = 0; ; attempt++) {
    if (await effective(token.value, token.accountId)) return;
    const delay = SESSION_EFFECTIVE_DELAYS_MS[attempt];
    if (delay === undefined) break;
    await sleep(delay);
  }
  // Deleted: nothing for the `exit` handler to look for. If the delete failed it keeps looking.
  await deleteSessionToken(token.id, token.accountId, env, deps).then(
    () => confirmMint(token),
    () => undefined
  );
  throw new CfSessionError(
    'cf_session_token_invalid',
    'Cloudflare did not put the new setup session token into effect. Try again in a minute.'
  );
}

export function cfProfileName(env: NodeJS.ProcessEnv = process.env): string {
  const name = env[CF_PROFILE_ENV]?.trim();
  return name || DEFAULT_CF_PROFILE;
}

/**
 * The command an operator runs to sign in for setup (shown in guidance text). cf is Setup's
 * optional dependency and is not on the operator's PATH, so the guidance runs the pinned version
 * through npx; the profile it creates is the one Setup's own cf reads.
 */
export function cfLoginCommand(env: NodeJS.ProcessEnv = process.env): string {
  return `npx cf@${CF_VERSION} auth create ${cfProfileName(env)}`;
}

function profileArgs(env: NodeJS.ProcessEnv): string[] {
  return ['--profile', cfProfileName(env)];
}

/**
 * Credentials cf prefers over `--profile` (current and deprecated names, and the global API key).
 * The operator's, or this session's own when it is being replaced.
 */
export const PROFILE_OVERRIDING_ENV = [
  'CLOUDFLARE_API_TOKEN',
  'CF_API_TOKEN',
  'CLOUDFLARE_API_KEY',
  'CF_API_KEY',
  'CLOUDFLARE_EMAIL',
  'CF_EMAIL',
] as const;

let profileCwd: string | null = null;

/**
 * An empty private directory to run profile calls in: cf reads `.env` / `.env.local` from its
 * working directory, and a `CLOUDFLARE_API_TOKEN` there would win over `--profile`.
 */
function profileWorkingDirectory(): string {
  if (profileCwd && existsSync(profileCwd)) return profileCwd;
  const dir = mkdtempSync(join(tmpdir(), 'authrim-cf-'));
  profileCwd = dir;
  process.once('exit', () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: an empty directory in the temp folder.
    }
  });
  return dir;
}

function runOptions(accountId?: string): CfRunOptions {
  // These calls run as the OAuth profile: no credential from the environment or a `.env` file.
  return {
    cwd: profileWorkingDirectory(),
    unsetEnv: PROFILE_OVERRIDING_ENV,
    ...(accountId ? { env: { CLOUDFLARE_ACCOUNT_ID: accountId } } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Signed-in state, accounts and granted scopes of the setup profile (`cf whoami --json`). */
export async function readCfIdentity(
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): Promise<CfIdentity> {
  let raw: unknown;
  try {
    raw = await deps.runCfJson(['whoami', '--json', ...profileArgs(env)], runOptions());
  } catch (error) {
    // cf reports "Not logged in" (and an unknown profile) as an error result.
    const reason = (error as { reason?: unknown }).reason;
    if (reason === 'error_result' || reason === 'exit') {
      throw new CfSessionError(
        'cf_not_logged_in',
        `Not signed in to Cloudflare with the cf profile "${cfProfileName(env)}". Run: ${cfLoginCommand(env)}`
      );
    }
    throw error;
  }
  const record = asRecord(raw) ?? {};
  const accounts = Array.isArray(record.accounts)
    ? record.accounts.flatMap((entry) => {
        const account = asRecord(entry);
        return typeof account?.id === 'string'
          ? [{ id: account.id, name: typeof account.name === 'string' ? account.name : undefined }]
          : [];
      })
    : [];
  const scopes = Array.isArray(record.scopes)
    ? record.scopes.filter((scope): scope is string => typeof scope === 'string')
    : [];
  return {
    authenticated: record.authenticated === true,
    email: typeof record.email === 'string' ? record.email : undefined,
    accounts,
    scopes,
  };
}

/** `CLOUDFLARE_ACCOUNT_ID` when set (it must be one of the profile's), else the only account. */
export function selectCfAccount(
  identity: CfIdentity,
  env: NodeJS.ProcessEnv = process.env
): string {
  const wanted = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (wanted) {
    if (!identity.accounts.some((account) => account.id === wanted)) {
      throw new CfSessionError(
        'cf_account_not_found',
        `CLOUDFLARE_ACCOUNT_ID is not an account of the cf profile "${cfProfileName(env)}".`
      );
    }
    return wanted;
  }
  if (identity.accounts.length === 1) return identity.accounts[0].id;
  throw new CfSessionError(
    'cf_account_ambiguous',
    identity.accounts.length === 0
      ? `The cf profile "${cfProfileName(env)}" has no Cloudflare account.`
      : `The cf profile "${cfProfileName(env)}" has ${identity.accounts.length} accounts; set CLOUDFLARE_ACCOUNT_ID.`
  );
}

export function assertTokenCreateScope(
  identity: CfIdentity,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (identity.scopes.includes(TOKEN_CREATE_SCOPE)) return;
  throw new CfSessionError(
    'cf_token_scope_missing',
    `The cf profile "${cfProfileName(env)}" cannot create API tokens. Run ${cfLoginCommand(env)} again ` +
      'and turn on "Account API Token Provisioning" under Sensitive scopes on the consent screen.'
  );
}

interface PermissionGroup {
  id: string;
  name: string;
  scopes: string[];
}

async function listPermissionGroups(
  accountId: string,
  env: NodeJS.ProcessEnv,
  deps: CfSessionDependencies
): Promise<PermissionGroup[]> {
  const raw = await deps.runCfJson(
    ['accounts', 'tokens', 'permission-groups', 'list', ...profileArgs(env)],
    runOptions(accountId)
  );
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const group = asRecord(entry);
    if (typeof group?.id !== 'string' || typeof group.name !== 'string') return [];
    const scopes = Array.isArray(group.scopes)
      ? group.scopes.filter((scope): scope is string => typeof scope === 'string')
      : [];
    return [{ id: group.id, name: group.name, scopes }];
  });
}

/** The token policy for the session, from permission-group names. */
export function buildSessionPolicy(
  groups: readonly PermissionGroup[],
  accountId: string
): unknown[] {
  const pick = (names: readonly string[], scope: string) => {
    const missing: string[] = [];
    const ids = names.flatMap((name) => {
      const group = groups.find((entry) => entry.name === name && entry.scopes.includes(scope));
      if (!group) missing.push(name);
      return group ? [{ id: group.id }] : [];
    });
    return { ids, missing };
  };
  const account = pick(SESSION_ACCOUNT_PERMISSIONS, ACCOUNT_SCOPE);
  const zone = pick(SESSION_ZONE_PERMISSIONS, ZONE_SCOPE);
  const missing = [...account.missing, ...zone.missing];
  if (missing.length > 0) {
    throw new CfSessionError(
      'cf_permission_groups_missing',
      `Cloudflare permission groups not found: ${missing.join(', ')}`
    );
  }
  const accountResource = `${ACCOUNT_SCOPE}.${accountId}`;
  return [
    { effect: 'allow', permission_groups: account.ids, resources: { [accountResource]: '*' } },
    {
      effect: 'allow',
      permission_groups: zone.ids,
      resources: { [accountResource]: { [`${ZONE_SCOPE}.*`]: '*' } },
    },
  ];
}

export function sessionTokenNamePrefix(accountId: string): string {
  return `${SESSION_NAME_PREFIX}-${accountId.slice(0, 8)}-`;
}

/** When a session token was created, from its name, or null if it is not a session name. */
export function sessionTokenCreatedAt(name: string, accountId: string): number | null {
  const prefix = sessionTokenNamePrefix(accountId);
  if (!name.startsWith(prefix)) return null;
  const match = /^(\d{13})-[0-9a-f]{8}$/u.exec(name.slice(prefix.length));
  return match ? Number(match[1]) : null;
}

/**
 * Deletes session tokens of this account left by runs that died: expired, or older than the TTL.
 * Younger ones may belong to a command still running elsewhere and are kept. Best effort.
 */
export async function cleanupStaleSessionTokens(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): Promise<number> {
  const now = deps.now();
  const stale: string[] = [];
  for (let page = 1; page <= TOKEN_LIST_MAX_PAGES; page++) {
    const raw = await deps.runCfJson(
      [
        'accounts',
        'tokens',
        'list',
        '--page',
        String(page),
        '--per-page',
        String(TOKEN_LIST_PAGE_SIZE),
        // Expired tokens are left out by default; leftovers are usually expired by now.
        '--include-expired',
        ...profileArgs(env),
      ],
      runOptions(accountId)
    );
    const tokens = Array.isArray(raw) ? raw : [];
    for (const entry of tokens) {
      const token = asRecord(entry);
      if (typeof token?.id !== 'string' || typeof token.name !== 'string') continue;
      const createdAt = sessionTokenCreatedAt(token.name, accountId);
      if (createdAt === null) continue;
      const expiresAt =
        typeof token.expires_on === 'string' ? Date.parse(token.expires_on) : Number.NaN;
      const expired = Number.isFinite(expiresAt) && expiresAt <= now;
      if (expired || now - createdAt >= SESSION_TTL_MS) stale.push(token.id);
    }
    if (tokens.length < TOKEN_LIST_PAGE_SIZE) break;
  }
  let deleted = 0;
  for (const id of stale) {
    try {
      await deleteSessionToken(id, accountId, env, deps);
      deleted++;
    } catch {
      // A token another run deleted first, or a transient failure: it expires on its own.
    }
  }
  return deleted;
}

export interface CfSessionToken {
  id: string;
  value: string;
  accountId: string;
  expiresAt: number;
}

/**
 * The `--policies` value: the JSON itself. cf 1.0 no longer reads `@path` in an argument value, so
 * a policy file cannot be passed. A policy holds permission group ids and resource names, no
 * credential.
 */
function policiesArgument(policies: unknown): string {
  return JSON.stringify(policies);
}

/** Creates an account-owned API token as the cf profile; the value is only read from stdout. */
async function createAccountToken(
  input: { accountId: string; name: string; expiresAt: number; policy: unknown[] },
  env: NodeJS.ProcessEnv,
  deps: CfSessionDependencies
): Promise<CfSessionToken> {
  const raw = await deps.runCfJson(
    [
      'accounts',
      'tokens',
      'create',
      '--name',
      input.name,
      // Whole seconds: the API rejects fractional timestamps.
      '--expires-on',
      new Date(Math.floor(input.expiresAt / 1000) * 1000).toISOString().replace('.000Z', 'Z'),
      '--policies',
      policiesArgument(input.policy),
      ...profileArgs(env),
    ],
    runOptions(input.accountId)
  );
  const token = asRecord(raw);
  if (typeof token?.id !== 'string' || typeof token.value !== 'string' || !token.value) {
    throw new CfSessionError('cf_session_token_invalid', 'cf did not return the new API token.');
  }
  return {
    id: token.id,
    value: token.value,
    accountId: input.accountId,
    expiresAt: input.expiresAt,
  };
}

interface UnconfirmedMint {
  name: string;
  accountId: string;
}

/**
 * Session tokens whose create call started but whose result never reached `active`: still in
 * flight, or failed in a way that does not prove nothing was created (a timeout, cleaning up the
 * policy file, an unreadable reply). The process `exit` handler finds them by name.
 */
let unconfirmed: UnconfirmedMint[] = [];
const mintMarks = new WeakMap<CfSessionToken, UnconfirmedMint>();

function confirmMint(token: CfSessionToken): void {
  const mark = mintMarks.get(token);
  if (mark) unconfirmed = unconfirmed.filter((entry) => entry !== mark);
}

export async function mintSessionToken(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): Promise<CfSessionToken> {
  const policy = buildSessionPolicy(await listPermissionGroups(accountId, env, deps), accountId);
  const createdAt = deps.now();
  const name = `${sessionTokenNamePrefix(accountId)}${createdAt}-${deps.randomSuffix()}`;
  const mark: UnconfirmedMint = { name, accountId };
  unconfirmed.push(mark);
  const token = await createAccountToken(
    {
      accountId,
      name,
      expiresAt: createdAt + SESSION_TTL_MS,
      policy,
    },
    env,
    deps
  );
  mintMarks.set(token, mark);
  return token;
}

/**
 * The only permission of a bootstrap ticket. A ticket is an account-owned token that only names a
 * bootstrap run (the flows verify it, record its ID and revoke it); the token management itself
 * runs as the cf profile. It carries no power over Workers, data or tokens.
 */
export const BOOTSTRAP_TICKET_PERMISSION = 'Account Settings Read';

/** A policy that grants only `BOOTSTRAP_TICKET_PERMISSION` on the account. */
export function buildBootstrapTicketPolicy(
  groups: readonly PermissionGroup[],
  accountId: string
): unknown[] {
  const group = groups.find(
    (entry) => entry.name === BOOTSTRAP_TICKET_PERMISSION && entry.scopes.includes(ACCOUNT_SCOPE)
  );
  if (!group) {
    throw new CfSessionError(
      'cf_permission_groups_missing',
      `Cloudflare permission groups not found: ${BOOTSTRAP_TICKET_PERMISSION}`
    );
  }
  return [
    {
      effect: 'allow',
      permission_groups: [{ id: group.id }],
      resources: { [`${ACCOUNT_SCOPE}.${accountId}`]: '*' },
    },
  ];
}

/**
 * Mints a bootstrap ticket as the cf profile. Without `name`, it is named like a session token, so
 * a run that dies leaves it to the next run's clean-up.
 */
export async function mintBootstrapTicket(
  accountId: string,
  options: { name?: string; ttlMs: number },
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): Promise<CfSessionToken> {
  const policy = buildBootstrapTicketPolicy(
    await listPermissionGroups(accountId, env, deps),
    accountId
  );
  const createdAt = deps.now();
  return createAccountToken(
    {
      accountId,
      name:
        options.name ?? `${sessionTokenNamePrefix(accountId)}${createdAt}-${deps.randomSuffix()}`,
      expiresAt: createdAt + options.ttlMs,
      policy,
    },
    env,
    deps
  );
}

/**
 * Account API token operations run as the cf profile (which holds `account_api_tokens:create`).
 * Raw cf output: callers validate it. cf errors are thrown as `CfCliError`.
 */
export interface CfTokenOps {
  get(id: string): Promise<unknown>;
  /** One page of the inventory and cf's `result_info` for it (null when cf printed none). */
  listPage(page: number, perPage: number): Promise<{ result: unknown; resultInfo: unknown }>;
  permissionGroups(): Promise<unknown>;
  /** Creates a token without an expiry; the response carries its value. */
  create(input: { name: string; policies: readonly unknown[] }): Promise<unknown>;
  remove(id: string): Promise<void>;
}

const RESULT_INFO_LINE = /^result_info: (\{.*\})\s*$/mu;

export function cfProfileTokenOps(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): CfTokenOps {
  return {
    get: (id) =>
      deps.runCfJson(['accounts', 'tokens', 'get', id, ...profileArgs(env)], runOptions(accountId)),
    async listPage(page, perPage) {
      const args = [
        'accounts',
        'tokens',
        'list',
        '--page',
        String(page),
        '--per-page',
        String(perPage),
        ...profileArgs(env),
      ];
      const { stdout, stderr } = await deps.runCf(args, runOptions(accountId));
      let result: unknown;
      try {
        result = JSON.parse(stdout);
      } catch {
        throw new CfCliError({
          command: 'accounts tokens list',
          reason: 'invalid_json',
          exitCode: 0,
          detail: '',
        });
      }
      const info = RESULT_INFO_LINE.exec(stderr)?.[1];
      let resultInfo: unknown = null;
      if (info) {
        try {
          resultInfo = JSON.parse(info);
        } catch {
          resultInfo = null;
        }
      }
      return { result, resultInfo };
    },
    permissionGroups: () =>
      deps.runCfJson(
        ['accounts', 'tokens', 'permission-groups', 'list', ...profileArgs(env)],
        runOptions(accountId)
      ),
    create: (input) =>
      deps.runCfJson(
        [
          'accounts',
          'tokens',
          'create',
          '--name',
          input.name,
          '--policies',
          policiesArgument(input.policies),
          ...profileArgs(env),
        ],
        runOptions(accountId)
      ),
    remove: (id) => deleteSessionToken(id, accountId, env, deps),
  };
}

export async function deleteSessionToken(
  id: string,
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): Promise<void> {
  await deps.runCf(
    ['accounts', 'tokens', 'delete', id, '--force', ...profileArgs(env)],
    runOptions(accountId)
  );
}

export type WorkersPlan = 'paid' | 'free' | 'unknown';

/**
 * The account's Workers plan from its subscriptions (`rate_plan.id === 'workers_paid'`), read as
 * the OAuth profile (it has `billing:read`; the session token does not). `unknown` outside cf
 * mode, before sign-in, or when the read fails: it is a hint, never a gate.
 */
export async function readCfWorkersPlan(
  accountId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): Promise<WorkersPlan> {
  if (cloudflareCli(env) !== 'cf' || !accountId) return 'unknown';
  try {
    const raw = await deps.runCfJson(
      ['accounts', 'subscriptions', 'get', ...profileArgs(env)],
      runOptions(accountId)
    );
    if (!Array.isArray(raw)) return 'unknown';
    const paid = raw.some((entry) => {
      const plan = asRecord(asRecord(entry)?.rate_plan);
      return plan?.id === 'workers_paid';
    });
    return paid ? 'paid' : 'free';
  } catch {
    return 'unknown';
  }
}

interface ActiveSession {
  token: CfSessionToken;
  /** Account ID the operator had set before the session, restored on release. */
  previousAccountId: string | undefined;
}

let active: ActiveSession | null = null;
/** A token `releaseCfSession` took out of `active` and is still deleting. */
let releasing: CfSessionToken | null = null;
let exitReleaseRegistered = false;
let pending: Promise<CfSessionToken | null> | null = null;
let retained = false;
let cancelRefresh: (() => void) | null = null;

function stopRefreshTimer(): void {
  cancelRefresh?.();
  cancelRefresh = null;
}

/** Wait before retrying a refresh that failed (such as a network blip). */
export const SESSION_REFRESH_RETRY_MS = 5 * 60 * 1000;

/**
 * Replaces the token before it runs low even when nothing calls `ensureCfSession` (a CLI menu left
 * open, or code that reads `CLOUDFLARE_API_TOKEN` straight from the environment). A failed refresh
 * is retried every `SESSION_REFRESH_RETRY_MS` while the session lasts.
 */
function scheduleRefresh(delayMs: number, env: NodeJS.ProcessEnv, deps: CfSessionDependencies) {
  stopRefreshTimer();
  cancelRefresh = (deps.schedule ?? scheduleUnref)(() => {
    cancelRefresh = null;
    const session = active;
    void ensureCfSession(env, deps).catch(() => {
      // Still the same session (not released or replaced meanwhile): try again later.
      if (session && active === session && !cancelRefresh) {
        scheduleRefresh(SESSION_REFRESH_RETRY_MS, env, deps);
      }
    });
  }, delayMs);
}

function startRefreshTimer(
  token: CfSessionToken,
  env: NodeJS.ProcessEnv,
  deps: CfSessionDependencies
): void {
  const delay = Math.max(token.expiresAt - SESSION_REFRESH_MARGIN_MS - deps.now(), 60_000);
  scheduleRefresh(delay, env, deps);
}

/**
 * The Web UI outlives the command that started it: from now on only `releaseCfSession({ force })`
 * (its shutdown) ends the session, not the command's own end.
 */
export function retainCfSession(): void {
  retained = true;
}

/** Top-level commands that never reach Cloudflare: local config, source download, local dev, AWS. */
const NO_CLOUDFLARE_COMMANDS = new Set([
  'config',
  'download',
  'local',
  'aws',
  // Reads and writes the environment's lock only.
  'worker-deploy-tool',
  // Prints the local config and lock.
  'status',
  // Writes local CA files.
  'vc-ca-init',
]);

/**
 * Whether a CLI command may call Cloudflare and so needs the session (the CLI's preAction).
 * `path` is the command's names from the top level down, such as `['local', 'init']`.
 */
export function commandUsesCloudflare(
  path: readonly string[],
  options: Record<string, unknown>
): boolean {
  const [top] = path;
  if (top === undefined || NO_CLOUDFLARE_COMMANDS.has(top)) return false;
  if (path.length === 1 && top === 'init' && options.dryRun === true) return false;
  return true;
}

/**
 * Whether the command decides later if it reaches Cloudflare: plain `init` may start the Web UI,
 * where an AWS-only operator never needs a Cloudflare sign-in. Its session is then taken by the
 * Web server per request (Cloudflare routes only), or by `init` itself when the CLI setup is chosen.
 * `--cli`, `--config` and every other command keep the session taken before the action.
 */
export function cfSessionDeferredByCommand(
  path: readonly string[],
  options: Record<string, unknown>
): boolean {
  return (
    path.length === 1 &&
    path[0] === 'init' &&
    options.cli !== true &&
    options.config === undefined &&
    options.dryRun !== true
  );
}

/**
 * Takes the session for a CLI run that reaches Cloudflare; on failure prints the sign-in
 * guidance and exits, as the CLI has always done before such a command.
 */
export async function ensureCfSessionOrExit(): Promise<void> {
  registerCfSessionExitRelease();
  try {
    await ensureCfSession();
  } catch (error) {
    const [{ cfUnavailableGuidance }, { getLocale }] = await Promise.all([
      import('./cf-unavailable-guidance.js'),
      import('../i18n/index.js'),
    ]);
    const guidance = cfUnavailableGuidance({ error, locale: getLocale() });
    if (guidance) {
      console.error(`\n${guidance}\n`);
    } else {
      const message = error instanceof CfSessionError ? error.message : String(error);
      console.error(`Cloudflare sign-in (cf) failed: ${message}`);
    }
    process.exit(1);
  }
}

/** The running session, if any (for tests and diagnostics; never log `value`). */
export function activeCfSession(): Omit<CfSessionToken, 'value'> | null {
  if (!active) return null;
  const { value: _value, ...rest } = active.token;
  return rest;
}

/**
 * The account the cf profile can mint tokens for in this process: set only while setup's own
 * session is in use (cf mode, no operator token). Null otherwise; callers then keep their manual
 * path (a pasted token, a token file, or the operator's env token).
 */
export function cfProfileTokenAccount(env: NodeJS.ProcessEnv = process.env): string | null {
  if (cloudflareCli(env) !== 'cf' || !active) return null;
  return env.CLOUDFLARE_API_TOKEN === active.token.value ? active.token.accountId : null;
}

/** Why Setup cannot mint one-time tokens itself here; null when it can. */
export type CfBootstrapUnavailableReason =
  /** `AUTHRIM_CLOUDFLARE_CLI=wrangler` was set. */
  | 'wrangler_selected'
  /** This Node.js version is outside the range the pinned cf supports. */
  | 'node_unsupported'
  /** A supported Node.js, but the optional cf dependency is not installed. */
  | 'cf_not_installed'
  /** The operator's own `CLOUDFLARE_API_TOKEN` is in use instead of the cf session. */
  | 'operator_token'
  /** cf mode, but no session yet (not signed in with cf, or the sign-in failed). */
  | 'not_signed_in';

/**
 * The reason behind a null `cfProfileTokenAccount`, for telling the operator how to avoid the
 * manual one-time token. It reads state only: it never starts a session.
 */
export function cfBootstrapUnavailableReason(
  env: NodeJS.ProcessEnv = process.env,
  nodeVersion: string = process.versions.node,
  cfAvailable: () => boolean = cfInstalled
): CfBootstrapUnavailableReason | null {
  if (cfProfileTokenAccount(env) !== null) return null;
  if (cloudflareCli(env) !== 'cf') return 'wrangler_selected';
  if (!nodeSupportsCf(nodeVersion)) return 'node_unsupported';
  if (!cfAvailable()) return 'cf_not_installed';
  return env.CLOUDFLARE_API_TOKEN?.trim() ? 'operator_token' : 'not_signed_in';
}

/**
 * Starts the cf session when cf mode is on and the operator set no API token; replaces it when
 * less than `SESSION_REFRESH_MARGIN_MS` is left. Returns null when no session applies. Concurrent
 * callers share one mint.
 */
export async function ensureCfSession(
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): Promise<CfSessionToken | null> {
  if (cloudflareCli(env) !== 'cf') return null;
  if (active && env.CLOUDFLARE_API_TOKEN !== active.token.value) {
    // Someone replaced the env token: the operator's choice wins; forget ours (it still expires).
    active = null;
    stopRefreshTimer();
  }
  if (!active && env.CLOUDFLARE_API_TOKEN?.trim()) return null;
  if (active && active.token.expiresAt - deps.now() > SESSION_REFRESH_MARGIN_MS) {
    return active.token;
  }
  if (pending) return pending;
  pending = (async () => {
    const previous = active;
    let accountId = previous?.token.accountId;
    if (!accountId) {
      const identity = await readCfIdentity(env, deps);
      if (!identity.authenticated) {
        throw new CfSessionError(
          'cf_not_logged_in',
          `Not signed in to Cloudflare with the cf profile "${cfProfileName(env)}". Run: ${cfLoginCommand(env)}`
        );
      }
      accountId = selectCfAccount(identity, env);
      assertTokenCreateScope(identity, env);
      await cleanupStaleSessionTokens(accountId, env, deps).catch(() => 0);
    }
    const token = await mintSessionToken(accountId, env, deps);
    // Before anything uses it: the first REST call of a command may come right away. Until it is in
    // `active` it stays unconfirmed, so the `exit` handler still finds it by name.
    await awaitSessionTokenEffective(token, env, deps);
    // Same step as the confirmation: the `exit` handler always sees the token one way or the other.
    active = {
      token,
      previousAccountId: previous ? previous.previousAccountId : env.CLOUDFLARE_ACCOUNT_ID,
    };
    confirmMint(token);
    env.CLOUDFLARE_API_TOKEN = token.value;
    env.CLOUDFLARE_ACCOUNT_ID = accountId;
    startRefreshTimer(token, env, deps);
    // The replaced token is not deleted: a Wrangler child started with it may still be running.
    // It has under SESSION_REFRESH_MARGIN_MS left and a later run's clean-up removes it.
    return token;
  })();
  try {
    return await pending;
  } finally {
    pending = null;
  }
}

/** Deletes the session token and restores the environment. Safe to call more than once. */
export async function releaseCfSession(
  options: { force?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): Promise<void> {
  if (retained && !options.force) return;
  // A refresh in flight would otherwise put its new token in place after this release.
  while (pending) await pending.catch(() => null);
  stopRefreshTimer();
  const session = active;
  if (!session) return;
  active = null;
  if (env.CLOUDFLARE_API_TOKEN === session.token.value) delete env.CLOUDFLARE_API_TOKEN;
  if (env.CLOUDFLARE_ACCOUNT_ID === session.token.accountId) {
    if (session.previousAccountId === undefined) delete env.CLOUDFLARE_ACCOUNT_ID;
    else env.CLOUDFLARE_ACCOUNT_ID = session.previousAccountId;
  }
  releasing = session.token;
  try {
    await deleteSessionToken(session.token.id, session.token.accountId, env, deps).catch(
      () => undefined
    );
  } finally {
    if (releasing === session.token) releasing = null;
  }
}

/** Upper bound for the delete run from the `exit` handler (it blocks the process's exit). */
export const EXIT_RELEASE_TIMEOUT_MS = 15_000;

/**
 * `runOptions` for a synchronous run: the profile's environment without overriding credentials,
 * telemetry off as `cfChildEnv` sets it, and a fresh empty working directory of its own (the
 * shared one is removed by its own `exit` handler, which may run first).
 */
function runCfSyncDefault(
  args: readonly string[],
  options: { accountId: string; timeoutMs: number }
): string | null {
  const childEnv = cfChildEnv(process.env, { CLOUDFLARE_ACCOUNT_ID: options.accountId });
  for (const name of PROFILE_OVERRIDING_ENV) delete childEnv[name];
  const cleanEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(childEnv)) {
    if (value !== undefined) cleanEnv[name] = value;
  }
  const cwd = mkdtempSync(join(tmpdir(), 'authrim-cf-exit-'));
  try {
    const result = spawnSync(process.execPath, [resolveCfEntry(), ...args], {
      cwd,
      env: cleanEnv,
      // stdout only for a token list (ids and names; cf never prints existing token values).
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: options.timeoutMs,
      windowsHide: true,
    });
    return result.status === 0 && typeof result.stdout === 'string' ? result.stdout : null;
  } finally {
    try {
      rmSync(cwd, { recursive: true, force: true });
    } catch {
      // Best effort: an empty directory in the temp folder.
    }
  }
}

/** IDs of the tokens with the given names, read synchronously page by page. */
function findTokenIdsSync(
  names: ReadonlySet<string>,
  accountId: string,
  env: NodeJS.ProcessEnv,
  run: NonNullable<CfSessionDependencies['runCfSync']>,
  remainingMs: () => number
): Map<string, string> {
  const found = new Map<string, string>();
  for (let page = 1; page <= TOKEN_LIST_MAX_PAGES && remainingMs() > 0; page++) {
    const stdout = run(
      [
        'accounts',
        'tokens',
        'list',
        '--page',
        String(page),
        '--per-page',
        String(TOKEN_LIST_PAGE_SIZE),
        // A mint that timed out long ago may have produced a token that has expired since.
        '--include-expired',
        ...profileArgs(env),
      ],
      { accountId, timeoutMs: remainingMs() }
    );
    if (stdout === null) break;
    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      break;
    }
    const tokens = Array.isArray(raw) ? raw : [];
    for (const entry of tokens) {
      const token = asRecord(entry);
      if (
        typeof token?.name === 'string' &&
        names.has(token.name) &&
        typeof token.id === 'string'
      ) {
        found.set(token.name, token.id);
      }
    }
    if (found.size === names.size || tokens.length < TOKEN_LIST_PAGE_SIZE) break;
  }
  return found;
}

/** Wait before listing again for a mint not found yet (its create may still be landing). */
export const EXIT_RELEASE_RELIST_DELAY_MS = 2_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Deletes the session token synchronously, for the process `exit` event (it cannot await). Does
 * nothing for a session the Web UI retained (its shutdown releases it) or one already released;
 * finishes a release whose delete had not completed yet, and finds tokens whose mint was in
 * flight or failed unconfirmed by their names (listing once more after a short wait for any not
 * found: a create may still be landing). Takes at most about `EXIT_RELEASE_TIMEOUT_MS`. Best effort, never throws.
 */
export function releaseCfSessionSync(
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies
): void {
  if (retained) return;
  stopRefreshTimer();
  const token = active?.token ?? releasing;
  const mints = unconfirmed;
  active = null;
  releasing = null;
  unconfirmed = [];
  if (!token && mints.length === 0) return;
  const run = deps.runCfSync ?? runCfSyncDefault;
  const deadline = Date.now() + EXIT_RELEASE_TIMEOUT_MS;
  const remainingMs = () => deadline - Date.now();
  const remove = (id: string, accountId: string) =>
    run(['accounts', 'tokens', 'delete', id, '--force', ...profileArgs(env)], {
      accountId,
      timeoutMs: remainingMs(),
    });
  try {
    if (token) remove(token.id, token.accountId);
    for (const accountId of new Set(mints.map((mint) => mint.accountId))) {
      const names = new Set(
        mints.filter((mint) => mint.accountId === accountId).map((mint) => mint.name)
      );
      const removed = new Set<string>();
      for (let attempt = 0; attempt < 2 && remainingMs() > 0; attempt++) {
        if (attempt > 0)
          (deps.sleepSync ?? sleepSync)(Math.min(EXIT_RELEASE_RELIST_DELAY_MS, remainingMs()));
        const pendingNames = new Set([...names].filter((name) => !removed.has(name)));
        for (const [name, id] of findTokenIdsSync(pendingNames, accountId, env, run, remainingMs)) {
          if (remainingMs() <= 0) break;
          remove(id, accountId);
          removed.add(name);
        }
        if (removed.size === names.size) break;
      }
    }
  } catch {
    // The token still expires on its own, and the next run's clean-up removes it.
  }
}

/**
 * Makes a CLI command's end delete its session token even when it skips commander's `postAction`
 * (`process.exit`, an uncaught error). Registers one `exit` listener per process; later calls do
 * nothing. `target` is for tests.
 */
export function registerCfSessionExitRelease(
  env: NodeJS.ProcessEnv = process.env,
  deps: CfSessionDependencies = defaultDependencies,
  target: Pick<NodeJS.Process, 'once'> = process
): void {
  if (exitReleaseRegistered) return;
  exitReleaseRegistered = true;
  target.once('exit', () => releaseCfSessionSync(env, deps));
}

/** Tests only. */
export function resetCfSessionForTesting(): void {
  active = null;
  releasing = null;
  unconfirmed = [];
  pending = null;
  retained = false;
  exitReleaseRegistered = false;
  stopRefreshTimer();
}
