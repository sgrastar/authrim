/**
 * An admin change and its audit record, committed together where the deployment asks for it.
 *
 * Most admin handlers change a row and then write the audit record as a second, separate write
 * whose failure is tolerated (`writeAdminAuditLog`). A deployment that sets
 * `ADMIN_SETTINGS_AUDIT_CO_COMMIT=enabled` (the AWS runtime, whose admin audit log store lives in
 * the Admin database itself) must not work that way: there the change and its record commit in
 * one database transaction or not at all.
 *
 * `runAuditedAdminMutation` gives a handler one shape for both:
 *
 * - Co-commit off (Cloudflare): `change` runs on the ordinary adapter, then the record is written
 *   exactly as before, by `writeAfter` (default `writeAdminAuditLog`). Nothing changes there.
 * - Co-commit on: `change` runs inside one PostgreSQL transaction, on an adapter bound to it. The
 *   transaction first takes the administration lock (below), so two such changes never overlap. The
 *   record's statements are executed in the same transaction after `change` returns, each
 *   required to write exactly one row. Anything short of that rolls the whole transaction back:
 *   `change` returning no record, any statement of `change` failing (even one `change` caught),
 *   a batch row-count assertion failing, or the record not being preparable. A rolled-back
 *   `change` that returned no record still answers its value, so a refusal the handler decided
 *   inside `change` (a guard matched no row) reaches the caller as it does on Cloudflare, with
 *   nothing written.
 *
 * Inside `change`, every database call must go through the adapter it is given. The outer adapter
 * waits for the transaction's connection, so a call on it from inside `change` would wait on
 * itself until the server ends the transaction.
 */
import type { Context } from 'hono';
import {
  AdminAuditLogRepository,
  AuditLogDeliveryError,
  createLogger,
  type AdminAuthContext,
  type DatabaseAdapter,
  type Env,
  type ExecuteResult,
  type PreparedStatement,
  type TransactionContext,
} from '@authrim/ar-lib-core';
import { buildAdminAuditRow, writeAdminAuditLog, type AdminAuditRowInput } from './admin-shared';
import {
  AdminAuditDeliveryTimeoutError,
  adminAuditRequestWait,
  waitForAdminAuditWrite,
} from './admin-audit-wait';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyContext = Context<any, any, any>;

export interface AuditedAdminChange<T> {
  /** What the handler goes on with. */
  value: T;
  /**
   * The record of the change, or `null` when nothing was changed (a refusal). With co-commit on,
   * `null` rolls back whatever `change` wrote.
   */
  audit: AdminAuditRowInput | null;
  /**
   * `false`: the write matched no row (the row went away after the handler's checks). With
   * co-commit on, no record is committed for a change that did not happen: the transaction is
   * rolled back and the value answered. With co-commit off it is ignored, and the record is
   * written as these handlers always did.
   */
  changed?: boolean;
}

export interface AuditedAdminMutationOptions {
  /**
   * How the record is written when co-commit is off, for a handler whose existing writer is not
   * `writeAdminAuditLog` itself. Never called with co-commit on.
   */
  writeAfter?: (input: AdminAuditRowInput) => Promise<unknown>;
}

export const ADMIN_AUDITED_MUTATION_ENGINE_UNSUPPORTED =
  'admin_audited_mutation_engine_unsupported';
export const ADMIN_AUDITED_MUTATION_ROWS_MISMATCH = 'admin_audited_mutation_rows_mismatch';

/**
 * Whether this deployment commits admin changes with their audit records: the same switch as a
 * settings save's (settings-support.ts settingsAuditCoCommitEnabled, read here directly so this
 * module stays light). Unset: off. Any value other than `enabled` is refused, so a typo never
 * quietly falls back to the audit written after the change.
 */
export function adminAuditCoCommitEnabled(
  env: Pick<Env, 'ADMIN_SETTINGS_AUDIT_CO_COMMIT'>
): boolean {
  const value = env.ADMIN_SETTINGS_AUDIT_CO_COMMIT;
  if (value === undefined) return false;
  if (value === 'enabled') return true;
  throw new Error('settings_audit_co_commit_invalid');
}

/**
 * The row every co-committed change updates first, to itself: the platform super-admin role, which
 * every Admin database has from its baseline. The row lock it takes is held to the end of the
 * transaction, so administrator changes run one at a time and each one's statements see what the
 * one before committed.
 *
 * The last-administrator guards and the group revision checks are conditions inside single
 * statements. That decides a race on D1, which runs one write at a time; on PostgreSQL two
 * transactions would each judge by a state that does not yet include the other's change (two
 * administrators suspending each other would both pass "another one remains"). A plain UPDATE
 * serialises them without `SELECT ... FOR UPDATE`, a stricter isolation level or an advisory lock;
 * an engine with optimistic concurrency would instead refuse one of the two at commit.
 */
export const ADMIN_AUDITED_MUTATION_LOCK_ROLE_ID = 'role_ar_super_admin';
export const ADMIN_AUDITED_MUTATION_LOCK_UNAVAILABLE = 'admin_audited_mutation_lock_unavailable';

async function takeAdministrationLock(tx: TransactionContext): Promise<void> {
  const locked = await tx.execute('UPDATE admin_roles SET updated_at = updated_at WHERE id = ?', [
    ADMIN_AUDITED_MUTATION_LOCK_ROLE_ID,
  ]);
  if (locked.rowsAffected !== 1) throw new Error(ADMIN_AUDITED_MUTATION_LOCK_UNAVAILABLE);
}

/** Thrown inside the transaction to roll it back while still answering `change`'s value. */
class RolledBack<T> extends Error {
  constructor(readonly value: T) {
    super('admin_audited_mutation_rolled_back');
  }
}

/**
 * The outer adapter's interface over one open transaction. `batch` runs its statements in order
 * in that transaction and keeps the row-count assertions; a failed assertion (or any failed
 * statement) marks the view failed, so the transaction is rolled back even when the caller of
 * `batch` catches the error.
 */
function transactionAdapter(
  outer: DatabaseAdapter,
  tx: TransactionContext,
  state: { failed: boolean }
): DatabaseAdapter {
  const guarded = async <R>(run: () => Promise<R>): Promise<R> => {
    try {
      return await run();
    } catch (error) {
      state.failed = true;
      throw error;
    }
  };
  const runBatch = async (statements: PreparedStatement[]): Promise<ExecuteResult[]> => {
    const results: ExecuteResult[] = [];
    for (const statement of statements) {
      const result = await tx.execute(statement.sql, statement.params);
      if (
        statement.expectedRowsAffected !== undefined &&
        result.rowsAffected !== statement.expectedRowsAffected
      )
        throw new Error('database_batch_rows_affected_mismatch');
      results.push(result);
    }
    return results;
  };
  return {
    query: (sql, params, options) => guarded(() => tx.query(sql, params, options)),
    queryOne: (sql, params, options) => guarded(() => tx.queryOne(sql, params, options)),
    execute: (sql, params) => guarded(() => tx.execute(sql, params)),
    batch: (statements) => guarded(() => runBatch(statements)),
    // A nested transaction joins this one: there is one connection and one commit.
    transaction: (fn) => guarded(() => fn(tx)),
    isHealthy: () => outer.isHealthy(),
    getType: () => outer.getType(),
    // The transaction's connection is the outer adapter's to close.
    close: async () => undefined,
  };
}

/**
 * The record's statements, prepared on the transaction's own adapter: whatever the log store
 * reads while preparing them is read on the transaction's connection, not on the outer adapter
 * (which would wait for that connection).
 */
async function prepareRecord(c: AnyContext, db: DatabaseAdapter, input: AdminAuditRowInput) {
  const env = c.env as Env;
  const row = await buildAdminAuditRow(c, input);
  if (typeof row.tenant_id !== 'string' || row.tenant_id.trim() === '')
    throw new AuditLogDeliveryError('admin_audit_tenant_required', input.action, 'unknown');
  if (!(c.get('adminAuth') as AdminAuthContext | undefined))
    throw new AuditLogDeliveryError('admin_audit_actor_required', input.action, row.tenant_id);
  return new AdminAuditLogRepository(db, env).prepareAuditLog(row);
}

/**
 * The record written after a change that is already saved, whose failure is tolerated. The log
 * store write has no time limit of its own, and nothing here acts on its answer, so the response
 * does not wait for it past the request's limit: the write goes on behind the response.
 */
async function writeToleratedRecord(c: AnyContext, input: AdminAuditRowInput): Promise<void> {
  try {
    await waitForAdminAuditWrite(
      writeAdminAuditLog(c, input),
      adminAuditRequestWait(c),
      input.action
    );
  } catch (error) {
    // writeAdminAuditLog itself never throws: this is the wait running out.
    if (!(error instanceof AdminAuditDeliveryTimeoutError)) throw error;
    createLogger()
      .module('ADMIN')
      .error('Admin audit record not stored within the request wait', { action: input.action });
  }
}

/**
 * Runs `change` and records it. See the file comment for what each deployment does with it.
 *
 * `adapter` is the Admin database adapter the handler already uses; `change` receives the adapter
 * to build its repositories on (the same one with co-commit off).
 */
export async function runAuditedAdminMutation<T>(
  c: AnyContext,
  adapter: DatabaseAdapter,
  change: (db: DatabaseAdapter) => Promise<AuditedAdminChange<T>>,
  options: AuditedAdminMutationOptions = {}
): Promise<T> {
  if (!adminAuditCoCommitEnabled(c.env as Env)) {
    const outcome = await change(adapter);
    if (outcome.audit) {
      if (options.writeAfter) await options.writeAfter(outcome.audit);
      else await writeToleratedRecord(c, outcome.audit);
    }
    return outcome.value;
  }
  // Only PostgreSQL's callback transaction can roll back; D1's runs each statement at once.
  if (!/postgres/u.test(adapter.getType()))
    throw new Error(ADMIN_AUDITED_MUTATION_ENGINE_UNSUPPORTED);
  try {
    return await adapter.transaction(async (tx) => {
      await takeAdministrationLock(tx);
      const state = { failed: false };
      const db = transactionAdapter(adapter, tx, state);
      const outcome = await change(db);
      if (!outcome.audit || outcome.changed === false) throw new RolledBack(outcome.value);
      // A statement `change` caught the failure of leaves the transaction unusable or partial.
      if (state.failed) throw new Error(ADMIN_AUDITED_MUTATION_ROWS_MISMATCH);
      const record = await prepareRecord(c, db, outcome.audit);
      for (const statement of record.statements) {
        const result = await tx.execute(statement.sql, statement.params);
        if (
          statement.expectedRowsAffected !== undefined &&
          result.rowsAffected !== statement.expectedRowsAffected
        )
          throw new Error(ADMIN_AUDITED_MUTATION_ROWS_MISMATCH);
      }
      return outcome.value;
    });
  } catch (error) {
    if (error instanceof RolledBack) return error.value as T;
    throw error;
  }
}
