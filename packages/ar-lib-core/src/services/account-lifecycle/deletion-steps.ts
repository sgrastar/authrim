/**
 * The account deletion's steps: one ordered table (`ACCOUNT_DELETION_STEPS`), the subsets each
 * state runs (`STATE_STEPS`), and the verification contract (`accountDeletionContract`, VC) that
 * `verify` evaluates. Both the normal runner and reassert mode iterate this table; there is no
 * other step list. What a step does lives in the runtime's implementation (`impl`); what must hold
 * afterwards (its postcondition) lives here, as reads selecting the account's rows by ownership
 * only, never by the write's own pre-state condition (spec S6 PR 2a §5).
 */
import type { DatabaseAdapter } from '../../db/adapter';
import { ACCOUNT_IDENTIFIER_WRITE_NAMESPACE } from '../account-identifier-write-ban';
import {
  ACCOUNT_PII_OPERATIONS_NOT_NEUTRALISED_SQL,
  piiOperationOwnershipParams,
} from '../pii-operation-neutralisation';
import { accountDeletionRowIdPrefix, type AccountDeletionKind } from './deletion-plan';
import type { AccountDeletionPlan } from './deletion-plan';

export const ACCOUNT_DELETION_STEP_IDS = [
  'ensure_accept',
  'settle',
  'freeze',
  'recollect',
  'persisted',
  'retention_tombstone',
  'deletion_snapshot',
  'erase_pii',
  'identifier_values',
  'end_sessions',
  'kind_extras',
  'finalize',
  'anchor_tombstone',
  'subject_delete',
  'authz_rows',
  'metadata_tombstone',
  'end_sessions_deleted',
  'verify',
  'mark_ready',
] as const;

export type AccountDeletionStepId = (typeof ACCOUNT_DELETION_STEP_IDS)[number];

/** The four stores a deletion writes: Core (account DB), PII, Admin and the tenant metadata DB. */
export interface AccountDeletionStores {
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
  admin: DatabaseAdapter;
  metadata: DatabaseAdapter;
}

/** What each step does, supplied by the runtime (stores, keys and side effects live there). */
export type AccountDeletionStepImplementations = Record<
  Exclude<AccountDeletionStepId, 'verify'>,
  (ctx: AccountDeletionContext) => Promise<void>
>;

export type AccountDeletionState = 'A' | 'B' | 'C' | 'D' | 'reassert';

export interface AccountDeletionContext {
  stores: AccountDeletionStores;
  tenantId: string;
  userId: string;
  accountId: string;
  /** X. */
  deletionId: string;
  plan: AccountDeletionPlan;
  state: AccountDeletionState;
  mode: 'normal' | 'reassert';
  /** identity_accounts.account_type ('user' accounts carry a deletion snapshot). */
  accountType: string;
  primarySubjectId: string | null;
  nowMs: () => number;
  /**
   * The retention base of this run (spec §5 step 6), fixed once per run: `retention_tombstone`
   * writes from it and its same-run postcondition checks against the same value.
   */
  retentionBaseMs: () => Promise<number>;
  /** Step ids this run has executed so far (the executor records them). */
  executed: Set<AccountDeletionStepId>;
  impl: AccountDeletionStepImplementations;
}

export interface AccountDeletionStep {
  id: AccountDeletionStepId;
  run(ctx: AccountDeletionContext): Promise<void>;
  /** What must hold once the step ran (null: checked by the step's own read-back, or no store effect). */
  postcondition: ((ctx: AccountDeletionContext) => Promise<boolean>) | null;
  /** Whether the step's postcondition belongs to the contract of this kind. */
  appliesTo(kind: AccountDeletionKind): boolean;
  /**
   * Checked only when this run executed the step: a later legitimate actor may change the store
   * (an administrator releases a tombstone, expiry cleanup deletes it).
   */
  sameRun?: boolean;
}

export const DAY_MS = 24 * 60 * 60 * 1000;

async function count(db: DatabaseAdapter, sql: string, params: unknown[]): Promise<number> {
  const row = await db.queryOne<{ count: number | string }>(sql, params, {
    consistencyClass: 'primary_required',
  });
  return Number(row?.count ?? 0);
}

const always = () => true;

function runImpl(id: Exclude<AccountDeletionStepId, 'verify'>) {
  return (ctx: AccountDeletionContext) => ctx.impl[id](ctx);
}

async function freezeHolds(ctx: AccountDeletionContext): Promise<boolean> {
  const marker = await count(
    ctx.stores.pii,
    `SELECT COUNT(*) AS count FROM pii_erasure_tombstones
      WHERE tenant_id = ? AND erasure_kind = 'account_marker' AND record_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  const anchor = await count(
    ctx.stores.pii,
    `SELECT COUNT(*) AS count FROM account_pii_records
      WHERE tenant_id = ? AND account_id = ? AND lifecycle_state <> 'active'`,
    [ctx.tenantId, ctx.accountId]
  );
  return marker === 1 && anchor === 1;
}

async function retentionHolds(ctx: AccountDeletionContext): Promise<boolean> {
  const index = ctx.plan.tombstone.emailIndex;
  if (!index) return true;
  const until = (await ctx.retentionBaseMs()) + ctx.plan.tombstone.retentionDays * DAY_MS;
  if (until <= ctx.nowMs()) return true;
  // By user id (any record id: the re-keyed `<userId>#…` row counts too), never by record_id.
  return (
    (await count(
      ctx.stores.pii,
      `SELECT COUNT(*) AS count FROM pii_erasure_tombstones
        WHERE tenant_id = ? AND erasure_kind = 'tombstone' AND user_id = ?
          AND email_blind_index = ? AND retention_until >= ?`,
      [ctx.tenantId, ctx.userId, index, until]
    )) > 0
  );
}

async function snapshotHolds(ctx: AccountDeletionContext): Promise<boolean> {
  if (ctx.accountType !== 'user') return true;
  const row = await ctx.stores.pii.queryOne<{ webhook_snapshot_json: string | null }>(
    `SELECT webhook_snapshot_json FROM account_pii_records WHERE tenant_id = ? AND account_id = ?`,
    [ctx.tenantId, ctx.accountId],
    { consistencyClass: 'primary_required' }
  );
  if (!row?.webhook_snapshot_json) return false;
  try {
    const parsed = JSON.parse(row.webhook_snapshot_json) as Record<string, unknown>;
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      Object.prototype.hasOwnProperty.call(parsed, `account-deletion:${ctx.tenantId}:${ctx.userId}`)
    );
  } catch {
    return false;
  }
}

async function erasureHolds(ctx: AccountDeletionContext): Promise<boolean> {
  const { pii, core } = ctx.stores;
  const anchorNotErased = await count(
    pii,
    `SELECT COUNT(*) AS count FROM account_pii_records
      WHERE tenant_id = ? AND user_id = ?
        AND (email IS NOT NULL OR phone_number IS NOT NULL OR preferred_username IS NOT NULL
          OR display_name IS NOT NULL OR claims_json <> '{}' OR custom_attributes_json <> '{}')`,
    [ctx.tenantId, ctx.userId]
  );
  const linked = await count(
    pii,
    `SELECT COUNT(*) AS count FROM linked_identities WHERE tenant_id = ? AND user_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  const screens = await count(
    pii,
    `SELECT COUNT(*) AS count FROM screen_responses WHERE tenant_id = ? AND user_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  const subjects = await count(
    pii,
    `SELECT COUNT(*) AS count FROM subject_identifiers
      WHERE tenant_id = ? AND (user_id = ? OR subject_id = ?)`,
    [ctx.tenantId, ctx.userId, ctx.userId]
  );
  const map = await count(
    pii,
    `SELECT COUNT(*) AS count FROM pii_erasure_tombstones
      WHERE tenant_id = ? AND erasure_kind = 'anonymization_map' AND record_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  const operations = await count(
    pii,
    ACCOUNT_PII_OPERATIONS_NOT_NEUTRALISED_SQL,
    piiOperationOwnershipParams(ctx.tenantId, ctx.userId)
  );
  const customFields = await count(
    core,
    `SELECT COUNT(*) AS count FROM identity_accounts
      WHERE tenant_id = ? AND user_id = ? AND custom_fields_json <> '{}'`,
    [ctx.tenantId, ctx.userId]
  );
  return (
    anchorNotErased === 0 &&
    linked === 0 &&
    screens === 0 &&
    subjects === 0 &&
    map === 0 &&
    operations === 0 &&
    customFields === 0
  );
}

async function identifierValuesHold(ctx: AccountDeletionContext): Promise<boolean> {
  const ban = await count(
    ctx.stores.admin,
    `SELECT COUNT(*) AS count FROM admin_coordination_state
      WHERE scope_id = ? AND namespace = '${ACCOUNT_IDENTIFIER_WRITE_NAMESPACE}'
        AND state_key = ? AND status = 'banned'`,
    [ctx.tenantId, ctx.userId]
  );
  const values = await count(
    ctx.stores.admin,
    `SELECT COUNT(*) AS count FROM mapped_identifiers
      WHERE tenant_id = ? AND account_id = ?
        AND record_kind IN ('stored_value', 'source_value', 'exception')`,
    [ctx.tenantId, ctx.userId]
  );
  return ban === 1 && values === 0;
}

/**
 * Anonymize: no passkey and no session left. The spec also names `session_clients`; the current
 * Core schema has no such table (only a legacy admin path mentions it), so it is not checked.
 */
async function kindExtrasHold(ctx: AccountDeletionContext): Promise<boolean> {
  const passkeys = await count(
    ctx.stores.core,
    `SELECT COUNT(*) AS count FROM passkeys WHERE tenant_id = ? AND user_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  const sessions = await count(
    ctx.stores.core,
    `SELECT COUNT(*) AS count FROM sessions WHERE tenant_id = ? AND user_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  return passkeys === 0 && sessions === 0;
}

/**
 * The account is `deleted`. The spec also asks for the Core audit marker; that marker is an
 * `idempotency_records` row with a 24 h TTL that the idempotency clean-up purges, so it is no
 * durable postcondition and is not checked.
 */
async function finalizeHolds(ctx: AccountDeletionContext): Promise<boolean> {
  return (
    (await count(
      ctx.stores.core,
      `SELECT COUNT(*) AS count FROM identity_accounts
        WHERE tenant_id = ? AND id = ? AND lifecycle_state = 'deleted'`,
      [ctx.tenantId, ctx.accountId]
    )) === 1
  );
}

async function anchorTombstoneHolds(ctx: AccountDeletionContext): Promise<boolean> {
  return (
    (await count(
      ctx.stores.pii,
      `SELECT COUNT(*) AS count FROM account_pii_records
        WHERE tenant_id = ? AND account_id = ? AND lifecycle_state = 'deleted'`,
      [ctx.tenantId, ctx.accountId]
    )) === 1
  );
}

async function subjectHolds(ctx: AccountDeletionContext): Promise<boolean> {
  if (!ctx.primarySubjectId) return true;
  return (
    (await count(
      ctx.stores.core,
      `SELECT COUNT(*) AS count FROM identity_subjects subject
        WHERE subject.tenant_id = ? AND subject.id = ?
          AND (subject.lifecycle_state = 'deleted'
            OR EXISTS (
              SELECT 1 FROM identity_accounts other
               WHERE other.tenant_id = subject.tenant_id
                 AND other.primary_subject_id = subject.id
                 AND other.id <> ?
                 AND other.lifecycle_state NOT IN ('deleting', 'deleted')))`,
      [ctx.tenantId, ctx.primarySubjectId, ctx.accountId]
    )) === 1
  );
}

async function authzHolds(ctx: AccountDeletionContext): Promise<boolean> {
  const { core } = ctx.stores;
  const roles = await count(
    core,
    `SELECT COUNT(*) AS count FROM role_assignments WHERE tenant_id = ? AND subject_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  const memberships = await count(
    core,
    `SELECT COUNT(*) AS count FROM group_memberships WHERE tenant_id = ? AND subject_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  const evaluations = await count(
    core,
    `SELECT COUNT(*) AS count FROM dynamic_group_evaluations WHERE tenant_id = ? AND user_id = ?`,
    [ctx.tenantId, ctx.userId]
  );
  return roles === 0 && memberships === 0 && evaluations === 0;
}

async function metadataTombstoneHolds(ctx: AccountDeletionContext): Promise<boolean> {
  return (
    (await count(
      ctx.stores.metadata,
      `SELECT COUNT(*) AS count FROM dynamic_group_evaluations
        WHERE tenant_id = ? AND eval_kind = 'user_evaluation' AND eval_key = ?
          AND status = 'erased' AND user_id IS NULL AND result_json IS NULL`,
      [ctx.tenantId, ctx.userId]
    )) === 1
  );
}

export const ACCOUNT_DELETION_STEPS: readonly AccountDeletionStep[] = [
  { id: 'ensure_accept', run: runImpl('ensure_accept'), postcondition: null, appliesTo: always },
  { id: 'settle', run: runImpl('settle'), postcondition: null, appliesTo: always },
  { id: 'freeze', run: runImpl('freeze'), postcondition: freezeHolds, appliesTo: always },
  { id: 'recollect', run: runImpl('recollect'), postcondition: null, appliesTo: always },
  { id: 'persisted', run: runImpl('persisted'), postcondition: null, appliesTo: always },
  {
    id: 'retention_tombstone',
    run: runImpl('retention_tombstone'),
    postcondition: retentionHolds,
    appliesTo: always,
    sameRun: true,
  },
  {
    id: 'deletion_snapshot',
    run: runImpl('deletion_snapshot'),
    postcondition: snapshotHolds,
    appliesTo: always,
  },
  { id: 'erase_pii', run: runImpl('erase_pii'), postcondition: erasureHolds, appliesTo: always },
  {
    id: 'identifier_values',
    run: runImpl('identifier_values'),
    postcondition: identifierValuesHold,
    appliesTo: always,
  },
  { id: 'end_sessions', run: runImpl('end_sessions'), postcondition: null, appliesTo: always },
  {
    id: 'kind_extras',
    run: runImpl('kind_extras'),
    postcondition: kindExtrasHold,
    appliesTo: (kind) => kind === 'anonymize',
  },
  { id: 'finalize', run: runImpl('finalize'), postcondition: finalizeHolds, appliesTo: always },
  {
    id: 'anchor_tombstone',
    run: runImpl('anchor_tombstone'),
    postcondition: anchorTombstoneHolds,
    appliesTo: always,
  },
  {
    id: 'subject_delete',
    run: runImpl('subject_delete'),
    postcondition: subjectHolds,
    appliesTo: always,
  },
  { id: 'authz_rows', run: runImpl('authz_rows'), postcondition: authzHolds, appliesTo: always },
  {
    id: 'metadata_tombstone',
    run: runImpl('metadata_tombstone'),
    postcondition: metadataTombstoneHolds,
    appliesTo: always,
  },
  {
    id: 'end_sessions_deleted',
    run: runImpl('end_sessions_deleted'),
    postcondition: null,
    appliesTo: always,
  },
  {
    id: 'verify',
    run: (ctx) => accountDeletionContract(ctx, ctx.plan.kind, ctx.executed),
    postcondition: null,
    appliesTo: always,
  },
  { id: 'mark_ready', run: runImpl('mark_ready'), postcondition: null, appliesTo: always },
];

const ids = (...list: AccountDeletionStepId[]) => list;
const range = (from: AccountDeletionStepId, to: AccountDeletionStepId) =>
  ACCOUNT_DELETION_STEP_IDS.slice(
    ACCOUNT_DELETION_STEP_IDS.indexOf(from),
    ACCOUNT_DELETION_STEP_IDS.indexOf(to) + 1
  );

/** Steps with a store side effect that are checked by their own read-backs (or have none). */
export const NO_POSTCONDITION: readonly AccountDeletionStepId[] = [
  'ensure_accept',
  'settle',
  'recollect',
  'end_sessions',
  'end_sessions_deleted',
  'persisted',
  'verify',
  'mark_ready',
];

/** What reassert mode leaves for later (recovery's state B after activation). */
export const REASSERT_DEFERRED: readonly AccountDeletionStepId[] = ['mark_ready'];

/** The step subset each state runs, in table order (spec §5 "Which steps run when"). */
export const STATE_STEPS: Readonly<Record<AccountDeletionState, readonly AccountDeletionStepId[]>> =
  {
    A: [...ACCOUNT_DELETION_STEP_IDS],
    B: ids('identifier_values', ...range('anchor_tombstone', 'mark_ready')),
    C: [...ACCOUNT_DELETION_STEP_IDS],
    D: ACCOUNT_DELETION_STEP_IDS.filter((id) => id !== 'finalize'),
    reassert: ACCOUNT_DELETION_STEP_IDS.filter((id) => !REASSERT_DEFERRED.includes(id)),
  };

/** A failed postcondition: the rows stay `prepared`, the caller's result stays `accepted`. */
export class AccountDeletionContractUnmetError extends Error {
  constructor(readonly stepId: AccountDeletionStepId) {
    super(`account_deletion_contract_unmet:${stepId}`);
    this.name = 'AccountDeletionContractUnmetError';
  }
}

/** The steps VC(kind, executed) checks: every applicable postcondition, same-run ones if executed. */
export function accountDeletionContractSteps(
  kind: AccountDeletionKind,
  executed: ReadonlySet<AccountDeletionStepId>
): AccountDeletionStep[] {
  return ACCOUNT_DELETION_STEPS.filter(
    (step) =>
      step.postcondition !== null &&
      step.appliesTo(kind) &&
      (!step.sameRun || executed.has(step.id))
  );
}

/**
 * VC(kind, executedStepIds): the conjunction of every applicable postcondition, the same on every
 * path. Throws `account_deletion_contract_unmet:<stepId>` at the first that does not hold.
 */
export async function accountDeletionContract(
  ctx: AccountDeletionContext,
  kind: AccountDeletionKind,
  executed: ReadonlySet<AccountDeletionStepId>
): Promise<void> {
  for (const step of accountDeletionContractSteps(kind, executed)) {
    // accountDeletionContractSteps selects only steps with a postcondition.
    if (step.postcondition === null || !(await step.postcondition(ctx)))
      throw new AccountDeletionContractUnmetError(step.id);
  }
}

/**
 * Runs the given subset of the table, in table order, recording what ran in `ctx.executed`. Every
 * step of the subset runs whatever the plan's kind (`kind_extras` does nothing for `delete`);
 * `appliesTo` decides only which postconditions the contract evaluates.
 */
export async function executeAccountDeletionSteps(
  ctx: AccountDeletionContext,
  subset: readonly AccountDeletionStepId[]
): Promise<void> {
  for (const id of subset) {
    if (!ACCOUNT_DELETION_STEP_IDS.includes(id)) throw new Error('account_deletion_step_unknown');
  }
  for (const step of ACCOUNT_DELETION_STEPS) {
    if (!subset.includes(step.id)) continue;
    await step.run(ctx);
    ctx.executed.add(step.id);
  }
}

/**
 * The retention base (spec §5 step 6): Core `deleted_at`; for a legacy account without one, the
 * earliest legacy `X:<n>` row; failing that, an existing tombstone with the plan's index; failing
 * that, now. Call once per run (the context memoises it).
 */
export async function readAccountDeletionRetentionBase(input: {
  stores: Pick<AccountDeletionStores, 'core' | 'pii'>;
  tenantId: string;
  userId: string;
  accountId: string;
  deletionId: string;
  emailIndex: string | null;
  nowMs: number;
}): Promise<number> {
  const account = await input.stores.core.queryOne<{ deleted_at: number | string | null }>(
    `SELECT deleted_at FROM identity_accounts WHERE tenant_id = ? AND id = ?`,
    [input.tenantId, input.accountId],
    { consistencyClass: 'primary_required' }
  );
  const deletedAt = account?.deleted_at === null ? null : Number(account?.deleted_at);
  if (deletedAt !== null && Number.isSafeInteger(deletedAt) && deletedAt > 0) return deletedAt;
  const legacy = await readEarliestLegacyRemovalSeconds(input.stores.core, {
    tenantId: input.tenantId,
    accountId: input.accountId,
    deletionId: input.deletionId,
  });
  if (legacy !== null) return legacy * 1000;
  if (input.emailIndex) {
    const tombstone = await input.stores.pii.queryOne<{ deleted_at: number | string | null }>(
      `SELECT MIN(deleted_at) AS deleted_at FROM pii_erasure_tombstones
        WHERE tenant_id = ? AND erasure_kind = 'tombstone' AND user_id = ?
          AND email_blind_index = ?`,
      [input.tenantId, input.userId, input.emailIndex],
      { consistencyClass: 'primary_required' }
    );
    const stored = tombstone?.deleted_at == null ? null : Number(tombstone.deleted_at);
    if (stored !== null && Number.isSafeInteger(stored) && stored > 0) return stored;
  }
  return input.nowMs;
}

/**
 * The legacy removal rows (`…:X:<n>`) of the deletion: neither the accept row nor a
 * content-addressed `…:X:i:<d32>` row.
 */
export const LEGACY_REMOVAL_ROWS_SQL = `tenant_id = ? AND outbox_kind = 'account_routing'
  AND subject_id = ? AND event_type = 'account_deleted'
  AND id LIKE ? AND id <> ? AND id NOT LIKE ?`;

export function legacyRemovalRowsParams(input: {
  tenantId: string;
  accountId: string;
  deletionId: string;
}): unknown[] {
  const prefix = accountDeletionRowIdPrefix(input.deletionId);
  return [input.tenantId, input.accountId, `${prefix}%`, `${prefix}accept`, `${prefix}i:%`];
}

/** The earliest `created_at` (seconds) of the legacy removal rows, or null when there are none. */
export async function readEarliestLegacyRemovalSeconds(
  core: DatabaseAdapter,
  input: { tenantId: string; accountId: string; deletionId: string }
): Promise<number | null> {
  const row = await core.queryOne<{ created_at: number | string | null }>(
    `SELECT MIN(created_at) AS created_at FROM core_event_outbox WHERE ${LEGACY_REMOVAL_ROWS_SQL}`,
    legacyRemovalRowsParams(input),
    { consistencyClass: 'primary_required' }
  );
  const value = row?.created_at == null ? null : Number(row.created_at);
  return value !== null && Number.isSafeInteger(value) && value > 0 ? value : null;
}
