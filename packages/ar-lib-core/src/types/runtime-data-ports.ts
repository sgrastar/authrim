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
  /**
   * The account's Core database for the session lifecycle gate, whatever the account's state (the
   * gate reads the state itself; this never permits authentication). Absent: the gate fails closed.
   * `not_found` when the directory routes no such account.
   */
  resolveAccountCoreForLifecycleGate?(input: {
    tenantId: string;
    accountId: string;
    nowMs?: number;
  }): Promise<DatabaseSource | 'not_found'>;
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
  /**
   * How an invitation link finds its tenant. `host_tenant`: each host serves one tenant and there
   * is no tenant directory to ask, so the link opens the sign-up of the host it names, and another
   * tenant's invitation is unknown there. Absent: the tenant directory resolves the link and an
   * invitation may lead to another tenant.
   */
  invitationTenant?: 'host_tenant';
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
 * One account store pair of a tenant: the Core store accounts are routed to (`tenant_core/users`)
 * and its PII store, resolved by the runtime as RuntimeAccountDirectoryEntry's stores are.
 */
export interface RuntimeAccountStore {
  coreBindingRef: string;
  piiBindingRef: string;
  coreDb: DatabaseSource;
  piiDb: DatabaseSource;
}

/**
 * The account directory reads the Admin console needs. The account methods have fixed semantics
 * (the same as the Cloudflare cross-shard reads they stand in for), so a caller cannot widen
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
  /**
   * The accounts of up to 500 user ids (legacy user ids, exact), for the contacts of a page of an
   * admin list: the cross-shard `findAdminContacts`. Each account is in any state but
   * `deleting`/`deleted` (`admin_view`) and has a PII owner row; an id without such an account is
   * simply absent from the result, never an error. At most one entry per id.
   */
  findAdminContacts(input: {
    tenantId: string;
    userIds: readonly string[];
  }): Promise<RuntimeAccountDirectoryEntry[]>;
  /**
   * Every account store of the tenant (and of no other tenant), for the tenant-wide RBAC read
   * views that tally role assignments and group memberships across them, as tenantCoreStores
   * does for `tenant_core/users`. Never empty for a tenant the runtime holds.
   */
  listAccountStores(input: { tenantId: string }): Promise<RuntimeAccountStore[]>;
}
