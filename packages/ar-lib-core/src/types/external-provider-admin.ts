import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import type { AdminAuthContext } from './admin';
import type { Env } from './env';

export type ExternalProviderWriteAction = 'create' | 'update' | 'delete';

/** One administrator's change of a provider: a single statement that must touch exactly one row. */
export interface ExternalProviderWrite {
  action: ExternalProviderWriteAction;
  tenantId: string;
  providerId: string;
  core: DatabaseAdapter;
  statement: PreparedStatement;
}

/**
 * Commits a provider change together with its audit record, for a runtime whose administrator
 * changes and their records are one batch. Absent (on Cloudflare), the statement runs by itself.
 */
export interface ExternalProviderWritePort {
  /** `applied: false`: the statement matched no row, and nothing was written. */
  commit(write: ExternalProviderWrite): Promise<{ applied: boolean }>;
}

/**
 * The provider administration of a runtime that has no separate bridge to call: the bridge's
 * admin handlers in this process. The caller has authenticated the administrator and spent any
 * step-up receipt; the handlers check the permission again from `adminAuth`.
 */
export interface ExternalIdpAdminLocalPort {
  handle(
    request: Request,
    context: { env: Env; tenantId: string; adminAuth: AdminAuthContext }
  ): Promise<Response>;
}
