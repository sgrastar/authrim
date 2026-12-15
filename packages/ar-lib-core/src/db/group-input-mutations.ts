import type { DatabaseAdapter, PreparedStatement } from './adapter';
import {
  LIVE_SUBJECT_EXISTS_SQL,
  liveSubjectGuard,
  SubjectRemovedError,
} from '../services/account-lifecycle/live-subject-guard';

export interface GroupInputBoundaryScope {
  tenantId: string;
  userId: string;
  id: string;
}
export interface BeginGroupInputBoundary extends GroupInputBoundaryScope {
  operation: string;
  createdAt: number;
}
export type GroupBoundaryOutcome = 'completed' | 'failed' | 'accepted';
export interface GroupInputMutationCapability {
  begin(input: BeginGroupInputBoundary): Promise<void>;
  settle(input: GroupInputBoundaryScope, outcome: GroupBoundaryOutcome): Promise<void>;
}
export function assertGroupBoundary(input: GroupInputBoundaryScope): void {
  if (
    [input.tenantId, input.userId, input.id].some(
      (value) =>
        typeof value !== 'string' ||
        !value ||
        value.length > 512 ||
        [...value].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        )
    )
  )
    throw new Error('group_boundary_input_invalid');
}
const boundaryKey = (id: string) => `boundary:${id}`;

export function bumpGroupInputRevisionStatement(
  tenantId: string,
  userId: string,
  updatedAt = Date.now()
): PreparedStatement {
  // K3: creates (or bumps) the row only for a live subject; the batch it is in takes the S0 lock.
  return {
    sql: `INSERT INTO dynamic_group_evaluations(tenant_id,eval_kind,eval_key,user_id,input_revision,updated_at) SELECT ?,'user_evaluation',?,?,1,CAST(? AS BIGINT) WHERE ${LIVE_SUBJECT_EXISTS_SQL} ON CONFLICT(tenant_id,eval_kind,eval_key) DO UPDATE SET user_id=COALESCE(dynamic_group_evaluations.user_id,excluded.user_id),input_revision=dynamic_group_evaluations.input_revision+1,updated_at=excluded.updated_at`,
    params: [tenantId, userId, userId, updatedAt, tenantId, userId],
  };
}
export function bumpDynamicGroupEpochStatement(
  tenantId: string,
  updatedAt = Date.now()
): PreparedStatement {
  return {
    sql: `INSERT INTO core_coordination_state(scope_id,namespace,state_key,epoch_or_version,created_at,updated_at) VALUES (?,'dynamic_group_epoch','singleton',1,?,?) ON CONFLICT(scope_id,namespace,state_key) DO UPDATE SET epoch_or_version=COALESCE(core_coordination_state.epoch_or_version,0)+1,updated_at=excluded.updated_at`,
    params: [tenantId, updatedAt, updatedAt],
  };
}
export function beginGroupBoundaryStatement(input: BeginGroupInputBoundary): PreparedStatement {
  assertGroupBoundary(input);
  if (
    typeof input.operation !== 'string' ||
    !input.operation ||
    input.operation.length > 256 ||
    !Number.isSafeInteger(input.createdAt) ||
    input.createdAt < 1
  )
    throw new Error('group_boundary_input_invalid');
  return {
    sql: `INSERT INTO dynamic_group_evaluations(tenant_id,eval_kind,eval_key,user_id,binding_ref,cursor_id,status,input_revision,updated_at) VALUES (?,'user_evaluation',?,?,?,?,'writing',0,?)`,
    params: [
      input.tenantId,
      boundaryKey(input.id),
      input.userId,
      input.operation,
      input.id,
      input.createdAt,
    ],
  };
}
export function settleGroupBoundaryStatement(
  input: GroupInputBoundaryScope,
  outcome: GroupBoundaryOutcome
): PreparedStatement {
  assertGroupBoundary(input);
  if (!['completed', 'failed', 'accepted'].includes(outcome))
    throw new Error('group_boundary_input_invalid');
  return {
    sql:
      outcome === 'failed'
        ? `UPDATE dynamic_group_evaluations SET status='failed' WHERE tenant_id=? AND eval_kind='user_evaluation' AND eval_key=? AND user_id=?`
        : `DELETE FROM dynamic_group_evaluations WHERE tenant_id=? AND eval_kind='user_evaluation' AND eval_key=? AND user_id=?${outcome === 'accepted' ? " AND status='failed'" : " AND status='writing'"}`,
    params: [input.tenantId, boundaryKey(input.id), input.userId],
  };
}
export function conditionalBumpForBoundarySettleStatement(
  input: GroupInputBoundaryScope,
  outcome: 'completed' | 'accepted',
  updatedAt = Date.now()
): PreparedStatement {
  const expectedStatus = outcome === 'accepted' ? 'failed' : 'writing';
  return {
    sql: `INSERT INTO dynamic_group_evaluations(tenant_id,eval_kind,eval_key,user_id,input_revision,updated_at) SELECT ?,'user_evaluation',?,?,1,CAST(? AS BIGINT) WHERE EXISTS (SELECT 1 FROM dynamic_group_evaluations WHERE tenant_id=? AND eval_kind='user_evaluation' AND eval_key=? AND user_id=? AND status=?) AND ${LIVE_SUBJECT_EXISTS_SQL} ON CONFLICT(tenant_id,eval_kind,eval_key) DO UPDATE SET user_id=COALESCE(dynamic_group_evaluations.user_id,excluded.user_id),input_revision=dynamic_group_evaluations.input_revision+1,updated_at=excluded.updated_at`,
    params: [
      input.tenantId,
      input.userId,
      input.userId,
      updatedAt,
      input.tenantId,
      boundaryKey(input.id),
      input.userId,
      expectedStatus,
      input.tenantId,
      input.userId,
    ],
  };
}

/**
 * The boundary insert of the SQL runtimes, K3-gated: written only for a live subject (the batch
 * puts the subject's S0 first). The plain statement above stays for the DSQL capability, whose
 * schema holds no `identity_accounts`.
 */
function beginGroupBoundaryLiveStatement(input: BeginGroupInputBoundary): PreparedStatement {
  const plain = beginGroupBoundaryStatement(input);
  return {
    sql: `INSERT INTO dynamic_group_evaluations(tenant_id,eval_kind,eval_key,user_id,binding_ref,cursor_id,status,input_revision,updated_at) SELECT ?,'user_evaluation',?,?,?,?,'writing',0,CAST(? AS BIGINT) WHERE ${LIVE_SUBJECT_EXISTS_SQL}`,
    params: [...(plain.params ?? []), input.tenantId, input.userId],
  };
}
export async function beginGroupInputBoundary(
  db: DatabaseAdapter,
  input: BeginGroupInputBoundary
): Promise<void> {
  if (db.groupInputMutations) return db.groupInputMutations.begin(input);
  if (db.getType() === 'aurora-dsql') throw new Error('group_boundary_capability_required');
  // K3: S0 first, then the gated boundary and revision; an absent, deleting or deleted subject
  // gets `SubjectRemovedError` and nothing is written.
  const lock = liveSubjectGuard(input.tenantId, input.userId).lockStatement;
  const statement = beginGroupBoundaryLiveStatement(input);
  const bump = bumpGroupInputRevisionStatement(input.tenantId, input.userId, input.createdAt);
  const [locked, result] =
    typeof db.batch === 'function'
      ? await db.batch([lock, statement, bump])
      : await (async () => {
          const lockResult = await db.execute(lock.sql, lock.params);
          const insertedBoundary = await db.execute(statement.sql, statement.params);
          await db.execute(bump.sql, bump.params);
          return [lockResult, insertedBoundary];
        })();
  if (locked.success && locked.rowsAffected === 0) throw new SubjectRemovedError();
  const inserted = db.getType() === 'd1' ? result.rowsAffected > 0 : result.rowsAffected === 1;
  if (!result.success || !Number.isSafeInteger(result.rowsAffected) || !inserted)
    throw new Error('group_boundary_write_failed');
}
export async function settleGroupInputBoundary(
  db: DatabaseAdapter,
  input: GroupInputBoundaryScope,
  outcome: GroupBoundaryOutcome
): Promise<void> {
  const statement = settleGroupBoundaryStatement(input, outcome);
  if (db.groupInputMutations) return db.groupInputMutations.settle(input, outcome);
  if (db.getType() === 'aurora-dsql') throw new Error('group_boundary_capability_required');
  if (outcome === 'failed') {
    const result = await db.execute(statement.sql, statement.params);
    if (!result.success) throw new Error('group_boundary_write_failed');
    return;
  }
  if (typeof db.batch === 'function') {
    // S0 first (K3): the re-insert of the revision is gated on a live subject.
    const [, , result] = await db.batch([
      liveSubjectGuard(input.tenantId, input.userId).lockStatement,
      conditionalBumpForBoundarySettleStatement(input, outcome),
      statement,
    ]);
    if (!result.success) throw new Error('group_boundary_write_failed');
    return;
  }
  const result = await db.execute(statement.sql, statement.params);
  if (!result.success) throw new Error('group_boundary_write_failed');
  if (result.rowsAffected > 0) {
    const bump = bumpGroupInputRevisionStatement(input.tenantId, input.userId);
    await db.execute(bump.sql, bump.params);
  }
}
