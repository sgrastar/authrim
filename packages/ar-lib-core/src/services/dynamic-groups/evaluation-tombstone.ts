import type { PreparedStatement } from '../../db/adapter';

/**
 * K6m: after an account deletion is finalized, its `user_evaluation` row in the tenant metadata
 * database becomes a permanent tombstone (`status = 'erased'`, every personal column cleared,
 * the lease taken away). The metadata database is not the account database, so the Core row
 * cannot fence it; the tombstone is the fence in that database. `eval_key` stays the user id: an
 * opaque, never-reused subject id. `user_id` is NULL, so the authorization DELETE by `user_id`
 * on a same-database tenant never removes it.
 */
export function tombstoneDynamicGroupEvaluationStatement(input: {
  tenantId: string;
  userId: string;
  now: number;
}): PreparedStatement {
  return {
    sql: `INSERT INTO dynamic_group_evaluations (tenant_id, eval_kind, eval_key, user_id, status, input_revision, updated_at)
          VALUES (?, 'user_evaluation', ?, NULL, 'erased', 0, ?)
          ON CONFLICT (tenant_id, eval_kind, eval_key) DO UPDATE SET
            user_id = NULL, result_json = NULL, unknown_groups_json = NULL, binding_ref = NULL,
            publication_generation = NULL, cursor_id = '', status = 'erased', lease_token = NULL,
            lease_until = 0, error_code = NULL, updated_at = excluded.updated_at`,
    params: [input.tenantId, input.userId, input.now],
  };
}

/** Write the tombstone (single statement on the tenant metadata database). */
export async function tombstoneDynamicGroupEvaluation(
  metadataDb: { execute(sql: string, params?: unknown[]): Promise<unknown> },
  input: { tenantId: string; userId: string; now: number }
): Promise<void> {
  const statement = tombstoneDynamicGroupEvaluationStatement(input);
  await metadataDb.execute(statement.sql, statement.params);
}
