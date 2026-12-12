import {
  beginGroupBoundaryStatement,
  settleGroupBoundaryStatement,
  type GroupInputMutationCapability,
  type BeginGroupInputBoundary,
  type TransactionContext,
  type PreparedStatement,
} from '@authrim/ar-lib-core/db/adapter';
import {
  assertDsqlProtectedIdentitySchema,
  type ProtectedIdentityDatabase,
} from './protected-identity-mutations';

const boundaryKey = (id: string) => `boundary:${id}`;

export function createDsqlGroupInputMutations(
  db: ProtectedIdentityDatabase,
  schema: string
): GroupInputMutationCapability {
  assertDsqlProtectedIdentitySchema(schema);
  const table = (name: string) => `"${schema}"."${name}"`;
  const qualify = (s: PreparedStatement) => ({
    ...s,
    sql: s.sql.replaceAll('dynamic_group_evaluations', table('dynamic_group_evaluations')),
  });
  async function revision(
    tx: TransactionContext,
    tenantId: string,
    userId: string,
    updatedAt = Date.now()
  ) {
    const result = await tx.execute(
      `INSERT INTO ${table('dynamic_group_evaluations')}(tenant_id,eval_kind,eval_key,user_id,input_revision,updated_at)
      VALUES ($1,'user_evaluation',$2,$2,1,$3)
      ON CONFLICT(tenant_id,eval_kind,eval_key) DO UPDATE SET user_id=COALESCE(${table('dynamic_group_evaluations')}.user_id,excluded.user_id),input_revision=${table('dynamic_group_evaluations')}.input_revision+1,updated_at=excluded.updated_at`,
      [tenantId, userId, updatedAt]
    );
    if (!result.success || result.rowsAffected !== 1) throw new Error('dsql_group_revision_failed');
  }
  type Boundary = {
    tenant_id: string;
    user_id: string | null;
    binding_ref: string | null;
    updated_at: number | string;
    status: string;
  };
  const read = (tx: TransactionContext, tenantId: string, id: string) =>
    tx.queryOne<Boundary>(
      `SELECT tenant_id,user_id,binding_ref,updated_at,status FROM ${table('dynamic_group_evaluations')}
       WHERE tenant_id=$1 AND eval_kind='user_evaluation' AND eval_key=$2`,
      [tenantId, boundaryKey(id)]
    );
  const exact = (row: Boundary, input: BeginGroupInputBoundary) => {
    if (
      row.tenant_id !== input.tenantId ||
      row.user_id !== input.userId ||
      row.binding_ref !== input.operation ||
      Number(row.updated_at) !== input.createdAt ||
      row.status !== 'writing'
    )
      throw new Error('group_boundary_operation_conflict');
  };
  return {
    async begin(input) {
      const statement = qualify(beginGroupBoundaryStatement(input));
      try {
        await db.retryableTransaction(async (tx) => {
          const previous = await read(tx, input.tenantId, input.id);
          if (previous) {
            exact(previous, input);
            return;
          }
          const result = await tx.execute(statement.sql, statement.params);
          if (!result.success || result.rowsAffected !== 1)
            throw new Error('dsql_group_boundary_failed');
          await revision(tx, input.tenantId, input.userId, input.createdAt);
        });
      } catch (error) {
        const committed = await read(db, input.tenantId, input.id);
        if (committed) {
          exact(committed, input);
          return;
        }
        throw error;
      }
    },
    async settle(input, outcome) {
      const statement = qualify(settleGroupBoundaryStatement(input, outcome));
      await db.retryableTransaction(async (tx) => {
        const result = await tx.execute(statement.sql, statement.params);
        if (!result.success || result.rowsAffected < 0 || result.rowsAffected > 1)
          throw new Error('dsql_group_boundary_failed');
        if (result.rowsAffected === 1 && outcome !== 'failed')
          await revision(tx, input.tenantId, input.userId);
      });
    },
  };
}

export function createDsqlGroupBoundarySchemaPlan(schema: string) {
  assertDsqlProtectedIdentitySchema(schema);
  return {
    scope: 'protected-group-boundaries' as const,
    fullRuntimeReady: false as const,
    tables: [
      {
        name: 'dynamic_group_evaluations',
        sql: `CREATE TABLE "${schema}"."dynamic_group_evaluations" (
      tenant_id TEXT COLLATE "C" NOT NULL,
      eval_kind TEXT COLLATE "C" NOT NULL CHECK (eval_kind IN ('user_evaluation', 'shard_scan')),
      eval_key TEXT COLLATE "C" NOT NULL,
      user_id TEXT COLLATE "C",
      binding_ref TEXT COLLATE "C",
      input_revision BIGINT NOT NULL DEFAULT 1,
      generation BIGINT NOT NULL DEFAULT 0,
      publication_generation TEXT COLLATE "C",
      rule_version BIGINT NOT NULL DEFAULT 0,
      core_version BIGINT NOT NULL DEFAULT -1,
      pii_version BIGINT NOT NULL DEFAULT -1,
      metadata_version BIGINT NOT NULL DEFAULT -1,
      epoch BIGINT NOT NULL DEFAULT -1,
      result_json TEXT CHECK (result_json IS NULL OR (jsonb_typeof(result_json::jsonb) IS NOT NULL)),
      route_version TEXT COLLATE "C" NOT NULL DEFAULT '',
      evaluated_at BIGINT,
      published_at BIGINT,
      invalidation_pending BIGINT NOT NULL DEFAULT 0 CHECK (invalidation_pending IN (0, 1)),
      unknown_groups_json TEXT CHECK (unknown_groups_json IS NULL OR (jsonb_typeof(unknown_groups_json::jsonb) IS NOT NULL)),
      cursor_id TEXT COLLATE "C" NOT NULL DEFAULT '',
      processed BIGINT NOT NULL DEFAULT 0,
      failures BIGINT NOT NULL DEFAULT 0,
      status TEXT COLLATE "C" NOT NULL DEFAULT 'pending',
      lease_token TEXT COLLATE "C",
      lease_until BIGINT NOT NULL DEFAULT 0,
      error_code TEXT COLLATE "C",
      attempts BIGINT NOT NULL DEFAULT 0,
      updated_at BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, eval_kind, eval_key))`,
      },
    ],
    indexes: [
      {
        name: 'idx_dynamic_group_eval_status',
        sql: `CREATE INDEX ASYNC "idx_dynamic_group_eval_status"
      ON "${schema}"."dynamic_group_evaluations" (tenant_id, eval_kind, status, updated_at)`,
      },
    ],
  };
}
