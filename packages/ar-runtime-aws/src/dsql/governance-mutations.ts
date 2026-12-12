import { createHash } from 'node:crypto';
import {
  assertLegalHoldMutation,
  createLegalHoldPlan,
  releaseLegalHoldPlan,
  legalHoldGuardStatement,
  type AccountGovernanceMutationCapability,
  type CreateLegalHoldInput,
  type ReleaseLegalHoldInput,
  type TransactionContext,
  type PreparedStatement,
  type ExecuteResult,
  accountDeletionPlan,
  type AccountDeletionInput,
  supportContextStatement,
} from '@authrim/ar-lib-core/db/adapter';
import {
  assertDsqlProtectedIdentitySchema,
  type ProtectedIdentityDatabase,
} from './protected-identity-mutations';

/** Shared existing governance handlers dispatch here; no new public management API is introduced. */
export function createDsqlGovernanceMutations(
  db: ProtectedIdentityDatabase,
  coreSchema: string,
  eventSchema: string
): AccountGovernanceMutationCapability {
  assertDsqlProtectedIdentitySchema(coreSchema);
  assertDsqlProtectedIdentitySchema(eventSchema);
  if (coreSchema === eventSchema) throw new Error('dsql_governance_event_schema_must_be_separate');
  const core = (table: string) => `"${coreSchema}"."${table}"`;
  const receipts = core('authrim_governance_mutation_receipts');
  const qualify = (statement: PreparedStatement): PreparedStatement => ({
    ...statement,
    sql: statement.sql.replace(
      /\b(legal_holds|core_audit_events|core_event_outbox|identity_accounts)\b/gu,
      (name) => `"${name === 'core_audit_events' ? eventSchema : coreSchema}"."${name}"`
    ),
  });
  const none = (): ExecuteResult[] =>
    Array.from({ length: 4 }, () => ({ success: true, rowsAffected: 0 }));
  async function mutate(
    kind: 'create' | 'release',
    input: CreateLegalHoldInput | ReleaseLegalHoldInput
  ): Promise<ExecuteResult[]> {
    assertLegalHoldMutation(input);
    // An HTTP retry obtains a new clock reading. The action payload, actor, scope and identifiers
    // remain pinned; its first committed event supplies effective/created time forever.
    const source = JSON.stringify([
      'account-governance-v1',
      kind,
      input.tenantId,
      input.accountId,
      input.holdId,
      input.eventId,
      input.operationId,
      input.actor,
      input.reasonCode,
      'expectedVersion' in input ? input.expectedVersion : null,
      'caseReference' in input ? input.caseReference : null,
      'expiresAt' in input ? input.expiresAt : null,
    ]);
    const sha = createHash('sha256').update(source).digest('hex');
    type Receipt = { input_sha256: string; source_json: string; applied: number | string };
    const read = (reader: TransactionContext) =>
      reader.queryOne<Receipt>(
        `SELECT input_sha256,source_json,applied FROM ${receipts} WHERE tenant_id=$1 AND operation_id=$2`,
        [input.tenantId, input.operationId]
      );
    const replay = (row: Receipt) => {
      if (row.input_sha256 !== sha || row.source_json !== source || Number(row.applied) !== 1)
        throw new Error('account_governance_operation_conflict');
      return none();
    };
    const prior = await read(db);
    if (prior) return replay(prior);
    try {
      return await db.retryableTransaction(async (tx) => {
        const prior = await read(tx);
        if (prior) return replay(prior);
        const plan = (
          kind === 'create'
            ? createLegalHoldPlan(input as CreateLegalHoldInput)
            : releaseLegalHoldPlan(input as ReleaseLegalHoldInput)
        ).map(qualify);
        const guard =
          kind === 'create'
            ? qualify(legalHoldGuardStatement(input.tenantId, input.accountId, input.now))
            : {
                sql: `UPDATE ${core('identity_accounts')} SET updated_at=CASE WHEN updated_at >= $1 THEN updated_at+1 ELSE $1 END
            WHERE tenant_id=$2 AND id=$3 AND active_legal_hold_id=$4 AND legal_hold_state='active'`,
                params: [input.now, input.tenantId, input.accountId, input.holdId],
              };
        const guarded = await tx.execute(guard.sql, guard.params);
        if (!guarded.success) throw new Error('dsql_governance_guard_failed');
        if (guarded.rowsAffected !== 1) return none();
        const mutation = await tx.execute(plan[0].sql, plan[0].params);
        if (!mutation.success) throw new Error('dsql_governance_write_failed');
        if (mutation.rowsAffected !== 1) return none();
        const effects = [];
        for (const statement of plan.slice(1)) {
          const result = await tx.execute(statement.sql, statement.params);
          if (!result.success || result.rowsAffected !== 1)
            throw new Error('dsql_governance_evidence_failed');
          effects.push(result);
        }
        const receipt = await tx.execute(
          `INSERT INTO ${receipts} (tenant_id,operation_id,input_sha256,source_json,applied,created_at)
          VALUES ($1,$2,$3,$4,1,$5)`,
          [input.tenantId, input.operationId, sha, source, input.now]
        );
        if (!receipt.success || receipt.rowsAffected !== 1)
          throw new Error('dsql_governance_receipt_failed');
        return [mutation, ...effects];
      });
    } catch (error) {
      const committed = await read(db);
      if (committed) return replay(committed);
      throw error;
    }
  }
  return {
    createLegalHold: (input) => mutate('create', input),
    releaseLegalHold: (input) => mutate('release', input),
    putSupportContext: async (input) => {
      const statement = qualify(supportContextStatement(input));
      return db.execute(statement.sql, statement.params);
    },
    async transitionAccountDeletion(input: AccountDeletionInput): Promise<boolean> {
      const statements = accountDeletionPlan(input).map(qualify);
      return db.retryableTransaction(async (tx) => {
        const guard = await tx.execute(statements[0].sql, statements[0].params);
        if (!guard.success) throw new Error('dsql_governance_guard_failed');
        if (guard.rowsAffected !== 1) return false;
        const account = await tx.queryOne<{
          user_id: string | null;
          account_type: string;
          registration_state: string;
          lifecycle_state: string;
        }>(
          `SELECT user_id,account_type,registration_state,lifecycle_state FROM ${core('identity_accounts')} WHERE tenant_id=$1 AND id=$2`,
          [input.tenantId, input.accountId]
        );
        if (!account) return false;
        if (account.lifecycle_state === input.state) return true;
        if (input.state === 'deleting' && account.lifecycle_state === 'deleted') return false;
        const changed = await tx.execute(statements[1].sql, statements[1].params);
        if (!changed.success || changed.rowsAffected !== 1)
          throw new Error('dsql_governance_write_failed');
        if (account.user_id !== null) {
          const revision = await tx.execute(
            `INSERT INTO ${core('dynamic_group_evaluations')} (tenant_id,eval_kind,eval_key,user_id,input_revision,updated_at)
            VALUES ($1,'user_evaluation',$2,$2,1,$3)
            ON CONFLICT(tenant_id,eval_kind,eval_key) DO UPDATE SET user_id=COALESCE(${core('dynamic_group_evaluations')}.user_id,excluded.user_id),input_revision=${core('dynamic_group_evaluations')}.input_revision+1,updated_at=excluded.updated_at`,
            [input.tenantId, account.user_id, input.now]
          );
          if (!revision.success || revision.rowsAffected !== 1)
            throw new Error('dsql_governance_write_failed');
          if (account.account_type === 'user' && input.state === 'deleted') {
            const eventId = `evt_${createHash('sha256')
              .update(JSON.stringify(['account-deleted-v1', input.tenantId, input.accountId]))
              .digest('hex')}`;
            const payloadJson = JSON.stringify({
              event_type: 'account.deleted',
              registration_state: account.registration_state,
              previous_registration_state: null,
              changed_field: null,
              occurred_at: input.now,
            });
            const outbox = await tx.execute(
              `INSERT INTO ${core('core_event_outbox')}
              (id,tenant_id,outbox_kind,topic,event_type,subject_type,subject_id,status,attempt_count,next_attempt_at,payload_json,created_at,updated_at)
              VALUES ($1,$2,'account_webhook','account.webhook','account.deleted','user',$3,'pending',0,0,$4,$5,$5)`,
              [eventId, input.tenantId, account.user_id, payloadJson, input.now]
            );
            if (!outbox.success || outbox.rowsAffected !== 1)
              throw new Error('dsql_governance_write_failed');
          }
        }
        return true;
      });
    },
  };
}
