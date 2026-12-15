import { createHash } from 'node:crypto';
import {
  assertRecordLastLoginInput,
  recordLastLoginStatement,
  type ProtectedIdentityMutationCapability,
  type RecordLastLoginInput,
  type TransactionContext,
} from '@authrim/ar-lib-core/db/adapter';

export interface ProtectedIdentityDatabase extends TransactionContext {
  retryableTransaction<T>(callback: (tx: TransactionContext) => Promise<T>): Promise<T>;
}

export function assertDsqlProtectedIdentitySchema(schema: string): void {
  if (!/^authrim_[a-z0-9_]{1,55}$/u.test(schema)) {
    throw new Error('dsql_protected_identity_schema_invalid');
  }
}

/** Native DSQL replacements for the atomic side effects of an identity write. */
export function createDsqlProtectedIdentityMutations(
  db: ProtectedIdentityDatabase,
  schema: string
): ProtectedIdentityMutationCapability {
  assertDsqlProtectedIdentitySchema(schema);
  const table = (name: string) => `"${schema}"."${name}"`;
  const receipts = table('authrim_identity_mutation_receipts');
  return {
    version: 'protected-identity-v1',
    async recordLastLogin(input: RecordLastLoginInput): Promise<boolean> {
      assertRecordLastLoginInput(input);
      const source = JSON.stringify([
        'last-login-v1',
        input.tenantId,
        input.accountId,
        input.userId,
        input.operationId,
        input.observedAtMs,
      ]);
      const digest = createHash('sha256').update(source).digest('hex');
      const eventId = `evt_${digest}`;
      type Receipt = { input_sha256: string; source_json: string; applied: number | string };
      const read = (reader: TransactionContext) =>
        reader.queryOne<Receipt>(
          `SELECT input_sha256,source_json,applied FROM ${receipts} WHERE tenant_id=$1 AND operation_id=$2`,
          [input.tenantId, input.operationId]
        );
      const outcome = (receipt: Receipt) => {
        const applied = Number(receipt.applied);
        if (
          receipt.input_sha256 !== digest ||
          receipt.source_json !== source ||
          (applied !== 0 && applied !== 1)
        ) {
          throw new Error('dsql_protected_identity_operation_conflict');
        }
        return applied === 1;
      };
      const previous = await read(db);
      if (previous) return outcome(previous);
      try {
        return await db.retryableTransaction(async (tx) => {
          const replay = await read(tx);
          if (replay) return outcome(replay);
          const statement = recordLastLoginStatement('postgres', input, table('identity_accounts'));
          const changed = await tx.execute(statement.sql, statement.params);
          if (!changed.success || changed.rowsAffected < 0 || changed.rowsAffected > 1) {
            throw new Error('dsql_protected_identity_write_invalid');
          }
          const applied = changed.rowsAffected === 1;
          if (applied) {
            const guestPayload = JSON.stringify({
              event_type: 'account.updated',
              registration_state: 'guest',
              previous_registration_state: null,
              changed_field: 'account',
              occurred_at: input.observedAtMs,
            });
            const registeredPayload = JSON.stringify({
              event_type: 'account.updated',
              registration_state: 'registered',
              previous_registration_state: null,
              changed_field: 'account',
              occurred_at: input.observedAtMs,
            });
            const outbox = await tx.execute(
              `INSERT INTO ${table('core_event_outbox')}
                (id,tenant_id,outbox_kind,topic,event_type,subject_type,subject_id,status,attempt_count,next_attempt_at,payload_json,created_at,updated_at)
               SELECT $1,tenant_id,'account_webhook','account.webhook','account.updated','user',user_id,'pending',0,0,
                      CASE WHEN registration_state='guest' THEN $2 ELSE $3 END,$4,$4
               FROM ${table('identity_accounts')} WHERE tenant_id=$5 AND id=$6 AND user_id=$7
                 AND account_type='user' AND lifecycle_state NOT IN ('deleted','deleting') AND directory_publication_state='active'`,
              [
                eventId,
                guestPayload,
                registeredPayload,
                input.observedAtMs,
                input.tenantId,
                input.accountId,
                input.userId,
              ]
            );
            if (!outbox.success || outbox.rowsAffected < 0 || outbox.rowsAffected > 1)
              throw new Error('dsql_protected_identity_write_invalid');
            const revision = await tx.execute(
              `INSERT INTO ${table('dynamic_group_evaluations')} (tenant_id,eval_kind,eval_key,user_id,input_revision,updated_at)
               VALUES ($1,'user_evaluation',$2,$2,1,$3)
               ON CONFLICT (tenant_id,eval_kind,eval_key) DO UPDATE SET user_id=COALESCE(${table('dynamic_group_evaluations')}.user_id,excluded.user_id),input_revision=${table('dynamic_group_evaluations')}.input_revision+1,updated_at=excluded.updated_at`,
              [input.tenantId, input.userId, input.observedAtMs]
            );
            if (!revision.success || revision.rowsAffected !== 1)
              throw new Error('dsql_protected_identity_write_invalid');
          }
          const receipt = await tx.execute(
            `INSERT INTO ${receipts} (tenant_id,operation_id,input_sha256,source_json,applied,created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
            [input.tenantId, input.operationId, digest, source, applied ? 1 : 0, input.observedAtMs]
          );
          if (!receipt.success || receipt.rowsAffected !== 1)
            throw new Error('dsql_protected_identity_write_invalid');
          return applied;
        });
      } catch (error) {
        // Never blindly replay an uncertain COMMIT. Only its exact durable receipt proves success.
        const committed = await read(db);
        if (committed) return outcome(committed);
        throw error;
      }
    },
  };
}

/**
 * Additive DSQL protection tables. The owning native Core plan must also supply identity_accounts.
 * These are not executed automatically and do not replace/rewrite PostgreSQL migrations.
 */
export function createDsqlIdentityProtectionSchemaPlan(schema: string) {
  assertDsqlProtectedIdentitySchema(schema);
  const definitions = {
    core_event_outbox: `id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
      tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
      outbox_kind TEXT COLLATE "C" NOT NULL CHECK (outbox_kind IN ('account_lifecycle', 'account_routing', 'account_webhook', 'plugin_hook', 'legal_hold_projection', 'lookup_retention_projection', 'guest_deletion_audit', 'tenant_placement_migration', 'credential_revocation')),
      topic TEXT COLLATE "C" NOT NULL DEFAULT 'core.event',
      event_type TEXT COLLATE "C" NOT NULL,
      event_version BIGINT NOT NULL DEFAULT 1,
      subject_type TEXT COLLATE "C",
      subject_id TEXT COLLATE "C",
      operation_id TEXT COLLATE "C",
      status TEXT COLLATE "C" NOT NULL DEFAULT 'pending',
      attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      max_attempts BIGINT NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
      next_attempt_at BIGINT,
      lease_owner TEXT COLLATE "C",
      claim_token TEXT COLLATE "C",
      lease_expires_at BIGINT,
      payload_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL`,
    dynamic_group_evaluations: `tenant_id TEXT COLLATE "C" NOT NULL,
      eval_kind TEXT COLLATE "C" NOT NULL CHECK (eval_kind IN ('user_evaluation', 'shard_scan')),
      eval_key TEXT COLLATE "C" NOT NULL,
      user_id TEXT COLLATE "C",
      input_revision BIGINT NOT NULL DEFAULT 1,
      updated_at BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, eval_kind, eval_key)`,
    authrim_identity_mutation_receipts: `tenant_id TEXT NOT NULL, operation_id TEXT NOT NULL,
      input_sha256 TEXT NOT NULL, source_json TEXT NOT NULL, applied BIGINT NOT NULL CHECK (applied IN (0, 1)),
      created_at BIGINT NOT NULL, PRIMARY KEY (tenant_id, operation_id)`,
  };
  return {
    scope: 'protected-identity-last-login' as const,
    fullRuntimeReady: false as const,
    schema,
    tables: Object.entries(definitions).map(([name, definition]) => ({
      name,
      sql: `CREATE TABLE "${schema}"."${name}" (${definition})`,
    })),
    indexes: [
      {
        name: 'idx_core_event_outbox_dispatch',
        table: 'core_event_outbox',
        unique: false,
        sql: `CREATE INDEX ASYNC "idx_core_event_outbox_dispatch" ON "${schema}"."core_event_outbox" (outbox_kind, status, next_attempt_at, created_at)`,
      },
    ],
  };
}
