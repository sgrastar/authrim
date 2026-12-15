/**
 * The audit every end-user account lifecycle change co-commits (ar-lib-core
 * `account-lifecycle/audit.ts`), on both runtimes, whatever ADMIN_DIRECTORY_AUDIT_CO_COMMIT says.
 * Without DB_ADMIN it throws: the change is refused (fail closed).
 */
import type { Context } from 'hono';
import {
  accountLifecycleAuditFromEnv,
  systemLifecycleAuditActor,
  type AccountLifecycleAudit,
  type AccountLifecycleAuditAction,
  type Env,
} from '@authrim/ar-lib-core';
import { buildAdminAuditRow } from './admin-shared';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyContext = Context<any, any, any>;

/** For a request: the caller (administrator, SCIM client, ...) as the admin audit names it. */
export async function accountLifecycleAuditFromContext(
  c: AnyContext,
  action: AccountLifecycleAuditAction,
  metadata?: Record<string, unknown>
): Promise<AccountLifecycleAudit> {
  const row = await buildAdminAuditRow(c, {
    action,
    resourceType: 'user',
    resourceId: null,
    result: 'success',
  });
  return accountLifecycleAuditFromEnv(
    c.env as Env,
    action,
    {
      ...(row.admin_user_id !== undefined ? { admin_user_id: row.admin_user_id } : {}),
      ...(row.admin_email !== undefined ? { admin_email: row.admin_email } : {}),
      ip_address: row.ip_address,
      user_agent: row.user_agent,
      ...(row.request_id !== undefined ? { request_id: row.request_id } : {}),
      ...(row.session_id !== undefined ? { session_id: row.session_id } : {}),
      ...(row.inline_metadata ? { inline_metadata: row.inline_metadata } : {}),
    },
    metadata
  );
}

/** For work without a request (a job, a scheduled step): a system actor named by its source. */
export function accountLifecycleAuditFromJob(
  env: Env,
  action: AccountLifecycleAuditAction,
  source: string,
  metadata?: Record<string, unknown>
): AccountLifecycleAudit {
  return accountLifecycleAuditFromEnv(env, action, systemLifecycleAuditActor(source), metadata);
}
