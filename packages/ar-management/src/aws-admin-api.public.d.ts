/**
 * The public types of `@authrim/ar-management/aws-admin-api` (the package's `types` export).
 *
 * A consumer's type-check reads this file instead of the implementation, so it does not pull the
 * whole Admin API's sources into its own program. The AWS runtime's program includes the DOM
 * library, under which sources written for the Workers types do not check. Types only: bundlers
 * and tests resolve `./aws-admin-api.ts`. `__tests__/aws-admin-api.test.ts` fails to compile if
 * the implementation stops matching these declarations.
 */
import type { Env } from '@authrim/ar-lib-core';

export type AwsAdminApiProfileName =
  | 'm0'
  | 'm1_settings'
  | 'm2_admin'
  | 'm3_directory'
  | 'm4_clients'
  | 'm5_users'
  | 'm6_tenants';

export declare const DEFAULT_AWS_ADMIN_API_PROFILE: AwsAdminApiProfileName;

export declare function isAwsAdminApiRoute(
  method: string,
  pathname: string,
  profileName?: AwsAdminApiProfileName
): boolean;

export declare const AWS_ADMIN_ACCOUNT_DIRECTORY_BUDGET_MS: number;

export interface AwsAdminApiRequestOptions {
  accountDirectoryEnv?: Env;
  startedAtMs?: number;
  nowMs?: () => number;
}

export declare function fetchAwsAdminApi(
  request: Request,
  env: Env,
  context: ExecutionContext,
  profileName?: AwsAdminApiProfileName,
  options?: AwsAdminApiRequestOptions
): Response | Promise<Response>;

/** The scheduled task's one event (`{"authrimTask":"admin-recovery","version":1}`). */
export declare const AWS_ADMIN_TASK_EVENT: Readonly<{ authrimTask: 'admin-recovery'; version: 1 }>;

export declare function isAwsAdminTaskEvent(event: unknown): boolean;

export declare const AWS_ADMIN_TASK_BOUNDS_MS: Readonly<{
  tick: number;
  pruneRows: number;
  recoveryItems: number;
  credentialPublicationStart: number;
  credentialPublicationRows: number;
  routingStart: number;
  routingRows: number;
  settlementStart: number;
  settlementItems: number;
  consentProjectionSlice: number;
  consentProjectionStart: number;
  consentProjectionItems: number;
  leftoverRecoveryItems: number;
  leftoverPrunePage: number;
  leftoverPruneRows: number;
  stateSweepStart: number;
  stateSweepPages: number;
  platformMaintenanceStart: number;
  platformMaintenanceItems: number;
}>;

export declare const AWS_ADMIN_TASK_UNIT_KEY: string;

export interface AwsAdminTaskStateStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface AwsAdminTaskLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>, error?: Error): void;
}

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
}

export interface AwsAdminTaskPlatformMaintenanceHooks {
  env?: Env;
  drainAuditEvents?: (input: {
    env: Env;
    deadlineMs: number;
    clock: () => number;
  }) => Promise<{ drained: number; more: boolean }>;
  registerRetentionScopes?: (input: {
    env: Env;
    deadlineMs: number;
    clock: () => number;
  }) => Promise<{ registered: number; more: boolean }>;
  pruneControlPermits?: (nowMs: number) => Promise<number>;
  pruneExternalSignInStates?: (nowMs: number) => Promise<number>;
}

export interface AwsAdminTaskTickInput {
  env: Env;
  tenantId: string;
  state: AwsAdminTaskStateStore;
  log: AwsAdminTaskLogger;
  startedAtMs?: number;
  nowMs?: () => number;
  stateSweep?: AwsAdminTaskStateSweep;
  platformMaintenance?: AwsAdminTaskPlatformMaintenanceHooks;
}

export type AwsAdminTaskStageName =
  | 'prune'
  | 'recovery'
  | 'credential-publication'
  | 'routing'
  | 'settlement'
  | 'consent-projection'
  | 'state-sweep'
  | 'platform-maintenance';

export interface AwsAdminTaskStageResult {
  units: number;
  failed: number;
  skipped_for_time: boolean;
  error?: string;
}

export interface AwsAdminTaskTickResult {
  prune: AwsAdminTaskStageResult;
  recovery: AwsAdminTaskStageResult;
  'credential-publication': AwsAdminTaskStageResult;
  routing: AwsAdminTaskStageResult;
  settlement: AwsAdminTaskStageResult;
  'consent-projection': AwsAdminTaskStageResult;
  'state-sweep': AwsAdminTaskStageResult;
  'platform-maintenance': AwsAdminTaskStageResult;
  unfinished_repeats: number;
  /** The stages this tick does not have (their counts are zero because they never run). */
  absent_stages: AwsAdminTaskStageName[];
  /** The stage that took the first place of this tick; null when none was waiting. */
  first_stage: AwsAdminTaskStageName | null;
  /** The stages still waiting for a turn, the longest first. */
  waiting_stages: AwsAdminTaskStageName[];
  /** Whether that list was saved; when not, the next tick follows the list the store still holds. */
  waiting_stages_saved: boolean;
}

export declare function runAwsScheduledPlatformMaintenance(input: {
  env: Env;
  tenantId: string;
  state: AwsAdminTaskStateStore;
  log: AwsAdminTaskLogger;
  deadlineMs: number;
  clock: () => number;
  hooks?: AwsAdminTaskPlatformMaintenanceHooks;
}): Promise<{
  units: number;
  failed: number;
  more: boolean;
  error?: string;
}>;

export declare function runAwsAdminTaskTick(
  input: AwsAdminTaskTickInput
): Promise<AwsAdminTaskTickResult>;

export declare function runAwsAdminTaskStateSweepTick(
  input: Omit<AwsAdminTaskTickInput, 'env' | 'stateSweep'> & {
    stateSweep: AwsAdminTaskStateSweep;
    env?: Env;
  }
): Promise<AwsAdminTaskTickResult>;
