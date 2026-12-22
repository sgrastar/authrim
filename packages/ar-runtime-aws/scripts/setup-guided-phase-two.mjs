/**
 * Phase two of a guided new environment (`finalize`): after the first administrator enrolled and
 * `close-admin-setup` succeeded, redeploy the SAME stacks with closed enrolment and the chosen
 * Admin API writes, so that they end up as a fresh deployment of that config would.
 *
 * Why this is safe in place (the evidence):
 * - The configs differ only in `adminDatabase.profile` and `adminApi`. The database stack's
 *   AdminDatabaseProfile only feeds the job's AUTHRIM_AWS_ADMIN_DATABASE_PROFILE (a Lambda
 *   environment update, no replacement); the "set only on a new InitializationId" switches
 *   (AdminDatabase, ControlDatabase) and the admin audit store are already on in phase one.
 * - `initialize` is re-run with the SAME InitializationId: the runtime secret version, the
 *   databases' schema markers and the role markers all carry it, so it re-applies grants only;
 *   `effectiveAdminRuntimeProfile` grants the configured `settings`/`administration`/`directory`/
 *   `clients`/`users` (only `setup` falls back to read_only once closed), and the Core, Lookup
 *   and PII writer roles (created in phase one beside the admin audit store) get their writes at
 *   those profiles.
 * - The manifest's adminApi becomes closed (m0, m1_settings, m2_admin, m3_directory, m4_clients
 *   or m5_users) and the workload is updated with the new manifest pin (environment and the
 *   manifest read policy; no replacement). The admin task function and its schedule are already
 *   there from phase one (its public hosts sign end users in, whose expired state the task sweeps);
 *   at m5_users the task also runs its user stages. Every change set is still refused if
 *   CloudFormation reports a replacement or removal.
 *
 * How: plan-2 must equal plan one except its config (same source, build, templates and CA),
 * so phase one's prepared and uploaded packages are reused unchanged. state-2 is a successor of
 * the completed phase-one state: the same initializationId, input version and uploads, every
 * stage that phase two does not change carried over as complete, and `stackUpdates` naming the
 * database and workload stacks the executor updates (UPDATE change sets) instead of creating.
 */
import { randomUUID } from 'node:crypto';
import { AwsSetupError } from './setup-aws-cli.mjs';
import { canonicalSetupJson } from './setup-execution-state.mjs';
import { EXECUTION_STAGES, normalizeExecutionConfig } from './setup-execution-plan.mjs';
import { ADMIN_TASK_ROLES_RECORD, AURORA_ROLES_RECORD } from './setup-database-engine.mjs';
import { SIGNING_KEY_RECORD } from './setup-signing-key-store.mjs';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_guided_${code}`);
};
export const FINALIZE_WRITES = [
  'tenants',
  'users',
  'clients',
  'directory',
  'administration',
  'settings',
  'none',
];
/**
 * What `finalize` enables when `--writes` is not given: `tenants` (full console management for a
 * new environment, multi-tenant creation included; narrower write sets remain available via
 * `--writes`).
 */
export const DEFAULT_FINALIZE_WRITES = 'tenants';
/** The phase-two stages; everything else is carried over from phase one. */
export const PHASE_TWO_STAGES = ['database', 'initialize', 'manifest', 'workload', 'complete'];
const same = (left, right) => canonicalSetupJson(left) === canonicalSetupJson(right);

/** Phase one's config with closed enrolment and the chosen writes; nothing else changes. */
export function phaseTwoConfig(config, writes) {
  if (!FINALIZE_WRITES.includes(writes)) fail('arguments_invalid');
  if (config.adminApi?.setupEnrolment !== 'open' || config.adminDatabase?.profile !== 'setup')
    fail('finalize_requires_open_phase_one');
  return normalizeExecutionConfig({
    ...config,
    adminDatabase: { profile: writes === 'none' ? 'read_only' : writes },
    adminApi:
      writes === 'none'
        ? { enabled: true, setupEnrolment: 'closed' }
        : { enabled: true, setupEnrolment: 'closed', writes },
  });
}

/** The written plan-2's writes choice (as phaseTwoConfig encodes it). */
export const phaseTwoWrites = (plan) => plan.config.adminApi.writes ?? 'none';

/** plan-2 may differ from plan one in its config only. */
export function assertPhaseTwoPlan(plan, plan2) {
  if (!same({ ...plan2, config: plan.config }, plan)) fail('finalize_source_changed');
}

/** The successor of a completed phase-one state, ready for `apply`-free resumption. */
export function phaseTwoState({ plan, planSha256, state, plan2Sha256 }) {
  if (
    state.formatVersion !== 1 ||
    state.planSha256 !== planSha256 ||
    state.status !== 'complete' ||
    !same(state.target, plan.config.target) ||
    EXECUTION_STAGES.some((stage) => state.stages[stage]?.status !== 'complete')
  )
    fail('finalize_requires_complete_phase_one');
  const carried = [
    ...EXECUTION_STAGES.filter((stage) => !PHASE_TWO_STAGES.includes(stage)),
    ...[AURORA_ROLES_RECORD, SIGNING_KEY_RECORD, ADMIN_TASK_ROLES_RECORD].filter(
      (stage) => state.stages[stage]
    ),
  ];
  const stackUpdates = {
    database: state.stages.database.stackId,
    workload: state.stages.workload.stackId,
  };
  if (Object.values(stackUpdates).some((id) => typeof id !== 'string'))
    fail('finalize_state_invalid');
  return {
    formatVersion: 1,
    operationId: randomUUID(),
    planSha256: plan2Sha256,
    target: state.target,
    backend: state.backend,
    role: state.role,
    initializationId: state.initializationId,
    inputVersion: state.inputVersion,
    ...(state.uploads ? { uploads: state.uploads } : {}),
    stages: Object.fromEntries(carried.map((stage) => [stage, state.stages[stage]])),
    stackUpdates,
    predecessor: { planSha256, operationId: state.operationId },
    status: 'inProgress',
  };
}
