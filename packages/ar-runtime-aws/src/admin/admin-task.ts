/**
 * The admin task function (`${StackName}-admin-task`, spec S6 PR 2b 7.1-7.3): invoked by the
 * EventBridge schedule every 15 minutes with exactly `{"authrimTask":"admin-recovery","version":1}`,
 * it runs one tick of the AWS Admin API's scheduled work (ar-management aws-admin-task.ts) over
 * its own runtime instance: every connection of the tick, the Admin and state databases included,
 * is opened for that tick with the 6.875 s statement bound and closed when it ends.
 *
 * The same code is deployed as the API function; the environment variable
 * `AUTHRIM_AWS_TASK_FUNCTION` decides the role (createAwsLambdaEntry): `admin-task` takes the task
 * event and refuses every other event, unset takes API Gateway events and refuses a task event.
 * The full tick runs only for a fresh environment whose Admin API writes users (`m5_users`). Its
 * state-sweep stage removes the sign-in state that has expired from the state database
 * (createAwsAdminTaskStateSweep), over the same statement-bounded state connection as the tick's
 * cursors. End users sign in whatever the Admin API writes, so under any other profile the tick
 * runs that stage alone; with no state sweep it logs `admin_recovery_disabled` and returns.
 */
import { Pool } from 'pg';
import { withReplicationSqlQueries } from '@authrim/ar-lib-core/services/deployment-replication/write-effects';
import type { AwsAdminTaskPlatformMaintenanceHooks } from '@authrim/ar-management/aws-admin-api';
import type { AwsAdminChallengeKeyStore } from './admin-webauthn-challenge-store';
import type { AwsAdminRuntime } from './admin-env';
import {
  AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
  createAwsAdminDatabaseAdapter,
} from './admin-database';
import { AWS_ADMIN_API_PROFILE_WRITES_PII } from './admin-api-config';
import { sweepAuthorizationCodes } from '../storage/postgres-authorization-code-settlement';
import {
  PostgresTokenRevocationStore,
  createTokenRevocationObligationSettler,
} from '../storage/postgres-token-revocation';
import { PostgresSessionClientStore } from '../storage/postgres-session-clients';
import { PostgresRefreshFamilyStore } from '../storage/postgres-refresh-families';
import { PostgresRateLimitStore } from '../storage/postgres-rate-limit';
import { PostgresReplayGuardStore } from '../storage/postgres-replay-guard';
import {
  PostgresTransientStateStore,
  type PostgresQueryClient,
} from '../storage/postgres-transient-state';

/** The value of `AUTHRIM_AWS_TASK_FUNCTION` on the task function. */
export const AWS_ADMIN_TASK_FUNCTION = 'admin-task';
/** How long the tick's cursors and unit record live without a tick refreshing them. */
export const AWS_ADMIN_TASK_STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** The key prefix of the task's entries in the state database's transient store. */
export const AWS_ADMIN_TASK_STATE_PREFIX = 'admin-task:';

/** The task's cursor store over the state database's transient store (kind `kv`). */
export function createAwsAdminTaskStateStore(
  state: AwsAdminChallengeKeyStore,
  tenantId: string
): { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> } {
  return {
    get: (key) => state.getKey({ tenantId, key: `${AWS_ADMIN_TASK_STATE_PREFIX}${key}` }),
    put: (key, value) =>
      state.putKey({
        tenantId,
        key: `${AWS_ADMIN_TASK_STATE_PREFIX}${key}`,
        value,
        ttlMs: AWS_ADMIN_TASK_STATE_TTL_MS,
      }),
  };
}

/** Every Admin-side connection of one tick: bounded per statement (7.3). */
export function createAwsAdminTaskDatabase(connectionString: string) {
  return createAwsAdminDatabaseAdapter(connectionString, {
    statementTimeoutMs: AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
  });
}

/** The tick's state database: a small pool, each connection bounded per statement. */
export function createAwsAdminTaskStateDb(connectionString: string) {
  return withReplicationSqlQueries(
    new Pool({
      connectionString,
      max: 2,
      connectionTimeoutMillis: 5_000,
      statement_timeout: AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
    })
  );
}

/** The expired sign-in state of the state database, one bounded page per call. */
export interface AwsAdminTaskStateSweep {
  expiredCodes(input: { limit: number; budgetMs: number }): Promise<{
    attempted: number;
    pending: number;
    failed: number;
    deletedCodes: number;
    deletedAdmissions: number;
  }>;
  revokedTokens(limit: number): Promise<number>;
  sessionClients(limit: number): Promise<number>;
  refreshFamilies(limit: number): Promise<number>;
  transientState(limit: number): Promise<number>;
  rateLimitCounters(limit: number): Promise<number>;
  replayRecords(limit: number): Promise<number>;
  /** The database's connection limit as the server reports it. Absent where the store cannot say. */
  connectionLimits?(this: void): Promise<{ maxConnections: number }>;
}

/**
 * Engine-specific: PostgreSQL's configured limit. The planned capacity of an environment is derived
 * from the instance class, so the tick records what the server itself answers beside it. The
 * connections in use are not read here: a role without statistics rights sees only its own
 * sessions in full, and the service's own metric counts them all.
 */
async function postgresConnectionLimits(
  db: PostgresQueryClient
): Promise<{ maxConnections: number }> {
  const { rows } = await db.query<{ max_connections: unknown }>(
    `SELECT CAST(current_setting('max_connections') AS BIGINT) AS max_connections`,
    []
  );
  const maxConnections = Number(rows[0]?.max_connections);
  if (!Number.isSafeInteger(maxConnections) || maxConnections <= 0)
    throw new Error('aws_admin_task_connection_limits_invalid');
  return { maxConnections };
}

/**
 * The state database's sweep over the PostgreSQL stores the tenant runtime writes: a replayed
 * code's revocations (access tokens and refresh families) are settled into the same stores the
 * token endpoints read, and every removal re-checks the row's expiry, so it is safe beside
 * requests and beside itself.
 */
export function createAwsAdminTaskStateSweep(db: PostgresQueryClient): AwsAdminTaskStateSweep {
  const revocations = new PostgresTokenRevocationStore(db);
  const sessions = new PostgresSessionClientStore(db);
  const families = new PostgresRefreshFamilyStore(db);
  const transient = new PostgresTransientStateStore(db);
  const counters = new PostgresRateLimitStore(db);
  const replays = new PostgresReplayGuardStore(db);
  const settler = createTokenRevocationObligationSettler(revocations, families);
  return {
    expiredCodes: ({ limit, budgetMs }) =>
      sweepAuthorizationCodes(db, { settler, limit, budgetMs }),
    revokedTokens: (limit) => revocations.pruneExpired(limit),
    sessionClients: (limit) => sessions.pruneExpired(limit),
    refreshFamilies: (limit) => families.pruneExpired({ limit }),
    transientState: (limit) => transient.pruneExpired(limit),
    rateLimitCounters: (limit) => counters.pruneExpired(limit),
    replayRecords: (limit) => replays.pruneExpired(limit),
    connectionLimits: () => postgresConnectionLimits(db),
  };
}

/** One tick's loaded deployment: its admin runtime and transient store, closed after the tick. */
export interface AwsAdminTaskDeployment {
  tenantId: string;
  admin: AwsAdminRuntime;
  state: AwsAdminChallengeKeyStore;
  /** The state database's sweep; without it the tick skips its state-sweep stage. */
  stateSweep?: AwsAdminTaskStateSweep;
  /** Shared scheduled platform maintenance hooks (audit drain, S3 Iceberg offload, permit GC). */
  platformMaintenance?: AwsAdminTaskPlatformMaintenanceHooks;
  close(): Promise<void>;
}

/** The tick of the state sweep alone (ar-management's runAwsAdminTaskStateSweepTick, lazily). */
export type AwsAdminTaskStateSweepTick = (input: {
  tenantId: string;
  state: ReturnType<typeof createAwsAdminTaskStateStore>;
  startedAtMs: number;
  log: AwsAdminTaskLog;
  stateSweep: AwsAdminTaskStateSweep;
  env?: ReturnType<AwsAdminRuntime['env']>;
  platformMaintenance?: AwsAdminTaskPlatformMaintenanceHooks;
}) => Promise<Record<string, unknown>>;

/** The tick itself (ar-management's runAwsAdminTaskTick, loaded lazily). */
export type AwsAdminTaskTick = (input: {
  admin: AwsAdminRuntime;
  tenantId: string;
  state: ReturnType<typeof createAwsAdminTaskStateStore>;
  startedAtMs: number;
  log: AwsAdminTaskLog;
  stateSweep?: AwsAdminTaskStateSweep;
  platformMaintenance?: AwsAdminTaskPlatformMaintenanceHooks;
}) => Promise<Record<string, unknown>>;

export interface AwsAdminTaskLog {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>, error?: Error): void;
}

export type AwsAdminTaskOutcome =
  | { status: 'refused' }
  | { status: 'disabled' }
  | { status: 'completed'; result: Record<string, unknown> };

const SAFE_TEXT = /^[A-Za-z0-9_.:-]{0,120}$/u;

/**
 * A key of the task's own records. Hyphens included: several parts of a tick are named with one
 * (`state-sweep`), and a key this refuses is left out of the line without a trace.
 */
const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

const safeString = (value: string): string => (SAFE_TEXT.test(value) ? value : '[withheld]');

/**
 * Only counts, flags and code-like strings reach the log, alone or in a list; any other text is
 * withheld.
 */
function safeContext(context: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context ?? {})) {
    if (!SAFE_KEY.test(key)) continue;
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
    else if (typeof value === 'string') out[key] = safeString(value);
    else if (Array.isArray(value))
      // Names only: anything in a list that is not a string is left out.
      out[key] = value.filter((item): item is string => typeof item === 'string').map(safeString);
    else if (typeof value === 'object') out[key] = safeContext(value as Record<string, unknown>);
  }
  return out;
}

/** JSON lines on stdout/stderr (CloudWatch), withholding anything that is not a code or count. */
export function createAwsAdminTaskLog(
  write: (level: 'INFO' | 'WARN' | 'ERROR', line: string) => void = (level, line) =>
    (level === 'ERROR' ? process.stderr : process.stdout).write(`${line}\n`)
): AwsAdminTaskLog {
  const emit = (
    level: 'INFO' | 'WARN' | 'ERROR',
    message: string,
    context?: Record<string, unknown>,
    error?: Error
  ) => {
    try {
      write(
        level,
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level,
          event: 'authrim.aws_admin_task',
          message: SAFE_TEXT.test(message.replaceAll(' ', '_'))
            ? message
            : 'admin_task_message_withheld',
          ...safeContext(context),
          ...(error && /^[a-z0-9_]{1,80}$/u.test(error.message)
            ? { errorCode: error.message }
            : {}),
        })
      );
    } catch {
      // A log line must never fail the tick.
    }
  };
  return {
    info: (message, context) => emit('INFO', message, context),
    warn: (message, context) => emit('WARN', message, context),
    error: (message, context, error) => emit('ERROR', message, context, error),
  };
}

export interface CreateAwsAdminTaskHandlerInput {
  /** `AUTHRIM_AWS_DEPLOYMENT_KIND`: the tick runs only for `fresh_environment`. */
  deploymentKind: string | undefined;
  /** Loads the deployment for one tick (its connections bounded); closed by the handler. */
  load(this: void): Promise<AwsAdminTaskDeployment>;
  /** Runs the tick; ar-management's runAwsAdminTaskTick otherwise. */
  tick?: AwsAdminTaskTick;
  /** Runs the sweep-only tick; ar-management's runAwsAdminTaskStateSweepTick otherwise. */
  sweepTick?: AwsAdminTaskStateSweepTick;
  log?: AwsAdminTaskLog;
  /** Test seam; `Date.now` otherwise. */
  nowMs?: () => number;
}

const defaultTick: AwsAdminTaskTick = async (input) => {
  const { runAwsAdminTaskTick } = await import('@authrim/ar-management/aws-admin-api');
  return (await runAwsAdminTaskTick({
    env: input.admin.env(),
    tenantId: input.tenantId,
    state: input.state,
    startedAtMs: input.startedAtMs,
    log: input.log,
    ...(input.stateSweep ? { stateSweep: input.stateSweep } : {}),
    ...(input.platformMaintenance ? { platformMaintenance: input.platformMaintenance } : {}),
  })) as unknown as Record<string, unknown>;
};

const defaultSweepTick: AwsAdminTaskStateSweepTick = async (input) => {
  const { runAwsAdminTaskStateSweepTick } = await import('@authrim/ar-management/aws-admin-api');
  return (await runAwsAdminTaskStateSweepTick(input)) as unknown as Record<string, unknown>;
};

/** Record the database's own connection limit for this tick; a failure to read it is logged. */
async function logConnectionLimits(
  deployment: AwsAdminTaskDeployment,
  log: AwsAdminTaskLog
): Promise<void> {
  const read = deployment.stateSweep?.connectionLimits;
  if (!read) return;
  try {
    const { maxConnections } = await read();
    log.info('admin_task_database_connections', { maxConnections });
  } catch (error) {
    log.warn('admin_task_database_connections_unavailable', {
      ...(error instanceof Error && /^[a-z0-9_]{1,80}$/u.test(error.message)
        ? { errorCode: error.message }
        : {}),
    });
  }
}

/**
 * The task function's handler. A refused event loads nothing. A tick that fails to load or throws
 * is logged and rethrown (the invocation fails; Lambda's own retry runs another tick, which is
 * harmless: every stage is idempotent).
 */
export function createAwsAdminTaskHandler(input: CreateAwsAdminTaskHandlerInput) {
  const log = input.log ?? createAwsAdminTaskLog();
  const clock = input.nowMs ?? Date.now;
  const tick = input.tick ?? defaultTick;
  const sweepTick = input.sweepTick ?? defaultSweepTick;
  return async (event: unknown): Promise<AwsAdminTaskOutcome> => {
    const startedAtMs = clock();
    const { isAwsAdminTaskEvent } = await import('@authrim/ar-management/aws-admin-api');
    if (!isAwsAdminTaskEvent(event)) {
      log.warn('admin_task_event_refused');
      return { status: 'refused' };
    }
    if (input.deploymentKind !== 'fresh_environment') {
      log.info('admin_recovery_disabled', { reason: 'not_fresh_environment' });
      return { status: 'disabled' };
    }
    let deployment: AwsAdminTaskDeployment;
    try {
      deployment = await input.load();
    } catch (error) {
      log.error('admin_task_load_failed', {}, error instanceof Error ? error : undefined);
      throw new Error('aws_admin_task_load_failed');
    }
    try {
      await logConnectionLimits(deployment, log);
      const config = deployment.admin.config;
      if (
        config.mode !== 'read_write' ||
        !(AWS_ADMIN_API_PROFILE_WRITES_PII as Record<string, boolean>)[config.profile]
      ) {
        if (!deployment.stateSweep) {
          log.info('admin_recovery_disabled', { reason: 'profile', profile: config.profile });
          return { status: 'disabled' };
        }
        const result = await sweepTick({
          tenantId: deployment.tenantId,
          state: createAwsAdminTaskStateStore(deployment.state, deployment.tenantId),
          startedAtMs,
          log,
          stateSweep: deployment.stateSweep,
          ...(deployment.platformMaintenance
            ? {
                env: deployment.admin.env(),
                platformMaintenance: deployment.platformMaintenance,
              }
            : {}),
        });
        return { status: 'completed', result };
      }
      const result = await tick({
        admin: deployment.admin,
        tenantId: deployment.tenantId,
        state: createAwsAdminTaskStateStore(deployment.state, deployment.tenantId),
        startedAtMs,
        log,
        ...(deployment.stateSweep ? { stateSweep: deployment.stateSweep } : {}),
        ...(deployment.platformMaintenance
          ? { platformMaintenance: deployment.platformMaintenance }
          : {}),
      });
      return { status: 'completed', result };
    } catch (error) {
      log.error('admin_task_tick_failed', {}, error instanceof Error ? error : undefined);
      throw new Error('aws_admin_task_tick_failed');
    } finally {
      await deployment.close().catch(() => undefined);
    }
  };
}

/** The refusal an API function answers to a task event (it never runs the tick). */
const TASK_EVENT_REFUSED = Object.freeze({
  statusCode: 400,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ error: 'untrusted_ingress' }),
  isBase64Encoded: false,
});

/**
 * The Lambda entry for either role: the task handler when `taskFunction` is `admin-task`; the API
 * handler (with task events refused before it) when unset; a handler refusing every event for any
 * other value. Only the role's own handler is built.
 */
export function createAwsLambdaEntry<ApiHandler extends (...args: never[]) => unknown>(input: {
  taskFunction: string | undefined;
  api(this: void): ApiHandler;
  task(this: void): (event: unknown) => Promise<AwsAdminTaskOutcome>;
}) {
  if (input.taskFunction === AWS_ADMIN_TASK_FUNCTION) return input.task();
  if (input.taskFunction !== undefined)
    return async (): Promise<never> => {
      throw new Error('aws_task_function_unknown');
    };
  const api = input.api();
  return async (...args: Parameters<ApiHandler>) => {
    // Any event naming a task (valid or not) is refused here, without loading the Admin API.
    const event: unknown = args[0];
    if (event !== null && typeof event === 'object' && Object.hasOwn(event, 'authrimTask'))
      return TASK_EVENT_REFUSED;
    return api(...args) as ReturnType<ApiHandler>;
  };
}
