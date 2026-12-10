import type { DatabaseSource } from '../db/adapter-source';
import type {
  AccountCoreDataContext,
  AccountDataContext,
  PortableTenantMetadataContext,
} from '../services/runtime-data-context';
import type { LookupIdentifierKind } from '../services/lookup-directory';

/** Trusted deployment adapters, never selected by a request header or request body. */
export interface RuntimeDataPorts {
  resolveTenant(tenantId: string): Promise<PortableTenantMetadataContext>;
  resolveAccount(input: {
    tenantId: string;
    indexKind: LookupIdentifierKind;
    identifier: string | { issuer: string; subject: string };
    expectedAccountId?: string;
    nowMs?: number;
  }): Promise<AccountDataContext>;
  resolveAccountCore(input: {
    tenantId: string;
    accountId: string;
    nowMs?: number;
  }): Promise<AccountCoreDataContext>;
  /** Audit resolution must also work for inactive accounts without permitting authentication. */
  resolveAccountPiiForAudit(input: {
    tenantId: string;
    accountId: string;
    nowMs?: number;
  }): Promise<DatabaseSource>;
  /**
   * Optional read access to the tenant's account directory, for a runtime that has no Cloudflare
   * registry or D1 shard bindings. Absent: callers keep their registry-backed path.
   */
  accountDirectory?: RuntimeAccountDirectoryReadPort;
}

/** A keyset position in the admin user list: the last entry shown (created_at DESC, id DESC). */
export interface RuntimeAccountDirectoryPosition {
  createdAt: number;
  id: string;
}

/**
 * One account the directory lists, with the stores it is routed to. The fields match the
 * Cloudflare cross-shard listing item; `coreDb`/`piiDb` are the stores the binding refs name,
 * resolved by the runtime (as AccountDataContext does) instead of from request-visible bindings.
 */
export interface RuntimeAccountDirectoryEntry {
  /** Canonical account id (`account:<legacyUserId>`). */
  id: string;
  legacyUserId: string;
  tenantId: string;
  accountType: string;
  lifecycleState: string;
  displayLabel: string | null;
  createdAt: number;
  coreBindingRef: string;
  piiBindingRef: string;
  coreDb: DatabaseSource;
  piiDb: DatabaseSource;
}

/**
 * The account directory reads the Admin users list needs. Both methods have fixed semantics (the
 * same as the Cloudflare cross-shard listing for the admin users list), so a caller cannot widen
 * them: account type `user` only; directory publication `active` only.
 */
export interface RuntimeAccountDirectoryReadPort {
  /**
   * Users in lifecycle `active`, `deprovisioned`, `suspended` or `locked`, newest first
   * (created_at DESC, id DESC), strictly after `after`. At most `limit` entries; `hasMore` says
   * whether another entry follows the last one returned.
   */
  listAdminUsers(input: {
    tenantId: string;
    limit: number;
    after: RuntimeAccountDirectoryPosition | null;
  }): Promise<{ entries: RuntimeAccountDirectoryEntry[]; hasMore: boolean }>;
  /**
   * Exact search for one user by email or user id, in any state but `deleting`/`deleted`
   * (the cross-shard `admin_view` purpose). Empty when nothing matches.
   */
  findAdminUser(input: {
    tenantId: string;
    identifier: string;
  }): Promise<RuntimeAccountDirectoryEntry[]>;
}
