/**
 * The account directory reads of the Admin console (RuntimeDataPorts.accountDirectory) over the
 * restored PostgreSQL stores. One Core store and one PII store per tenant: the listing is a
 * single keyset scan, with the semantics the Cloudflare cross-shard listing has for one shard.
 * An account is listed only when its directory publication is active and the restored Lookup
 * snapshot routes it to these stores at the account's route generation; that snapshot stands in
 * for the creation outbox the Cloudflare listing joins (PostgreSQL has no outbox table).
 * Read-only: no transaction, no lock, no trigger.
 */

import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { LookupIdentifierKind } from '@authrim/ar-lib-core/services/lookup-directory/index';
import type { ResolvedLookupMembership } from '@authrim/ar-lib-core/services/lookup-directory/index';
import type {
  RuntimeAccountDirectoryEntry,
  RuntimeAccountDirectoryReadPort,
} from '@authrim/ar-lib-core/types/runtime-data-ports';
import { isValidPersistedUserId } from '@authrim/ar-lib-core/utils/id';
import { dbInteger } from '@authrim/ar-lib-core/utils/db-row-values';

const MAX_LIMIT = 100;
const MAX_SEARCH_LENGTH = 320;
/** The most ids of one contacts read (cross-shard `findAdminContacts`). */
const MAX_CONTACT_IDS = 500;
/** Ids per statement of a contacts read. */
const CONTACT_ID_BATCH = 100;
// `account:` and a persisted user id (isValidPersistedUserId), the 21-character generated form
// included: it may begin with `-` or `_`.
const ACCOUNT_ID = /^account:(?:[a-zA-Z0-9][a-zA-Z0-9._:-]{0,247}|[A-Za-z0-9_-]{21})$/u;
const POSITION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;

const ACCOUNT_COLUMNS = `id, user_id, tenant_id, account_type, lifecycle_state, display_label,
       created_at, account_route_generation`;
/** The admin list's states (cross-shard `includeRestricted`); constants, never request input. */
const LIST_STATE_CLAUSE = `lifecycle_state IN ('active', 'deprovisioned', 'suspended', 'locked')`;
/** Exact search shows any state but being deleted or deleted (cross-shard `admin_view`). */
const ADMIN_VIEW_STATE_CLAUSE = `lifecycle_state NOT IN ('deleting', 'deleted')`;

interface DirectoryAccountRow {
  id: string;
  user_id: string | null;
  tenant_id: string;
  account_type: string;
  lifecycle_state: string;
  display_label: string | null;
  created_at: number | string | bigint;
  account_route_generation: number | string | bigint | null;
}

export interface AwsAccountDirectoryTenant {
  accountCoreByBindingRef: Readonly<Record<string, DatabaseAdapter>>;
  accountPiiByBindingRef: Readonly<Record<string, DatabaseAdapter>>;
}

export interface AwsAccountDirectoryDeps {
  /** The tenant's inventory; throws for a tenant the runtime does not hold. */
  requireTenant(tenantId: string): AwsAccountDirectoryTenant;
  /** One Lookup membership from the restored snapshot; throws when none or several match. */
  resolveMembership(input: {
    tenantId: string;
    indexKind: LookupIdentifierKind;
    identifier: string;
    expectedAccountId?: string;
  }): Promise<{ membership: ResolvedLookupMembership }>;
}

interface Stores {
  coreBindingRef: string;
  core: DatabaseAdapter;
  piiBindingRef: string;
  pii: DatabaseAdapter;
}

function singleStores(tenant: AwsAccountDirectoryTenant): Stores {
  const core = Object.entries(tenant.accountCoreByBindingRef);
  const pii = Object.entries(tenant.accountPiiByBindingRef);
  if (core.length !== 1 || pii.length !== 1) {
    throw new Error('aws_data_account_directory_store_unsupported');
  }
  return { coreBindingRef: core[0][0], core: core[0][1], piiBindingRef: pii[0][0], pii: pii[0][1] };
}

/** The account id an id names, as the cross-shard search reads it. */
function accountIdOf(id: string): string {
  return id.startsWith('account:') ? id : `account:${id}`;
}

function safeInteger(value: unknown, minimum: number): number | null {
  const number = dbInteger(value);
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= minimum
    ? number
    : null;
}

/** A row as the directory entry it is, or an error: never a row of another tenant. */
function checkedRow(row: DirectoryAccountRow, tenantId: string) {
  const createdAt = safeInteger(row.created_at, 0);
  const routeGeneration = safeInteger(row.account_route_generation, 1);
  if (
    row.tenant_id !== tenantId ||
    typeof row.id !== 'string' ||
    !ACCOUNT_ID.test(row.id) ||
    !isValidPersistedUserId(row.user_id) ||
    row.id !== `account:${row.user_id}` ||
    createdAt === null ||
    routeGeneration === null
  ) {
    throw new Error('aws_data_account_directory_row_invalid');
  }
  return { row, legacyUserId: row.user_id, createdAt, routeGeneration };
}

export function createAwsAccountDirectoryReadPort(
  deps: AwsAccountDirectoryDeps
): RuntimeAccountDirectoryReadPort {
  /**
   * The account's Lookup route must name exactly these stores at the account's generation, as the
   * cross-shard listing requires of the creation outbox. Anything else fails closed.
   */
  async function verifiedRoute(input: {
    tenantId: string;
    accountId: string;
    routeGeneration: number;
    stores: Stores;
  }): Promise<void> {
    let membership: ResolvedLookupMembership;
    try {
      ({ membership } = await deps.resolveMembership({
        tenantId: input.tenantId,
        indexKind: 'account_id',
        identifier: input.accountId,
        expectedAccountId: input.accountId,
      }));
    } catch {
      throw new Error('aws_data_account_directory_route_invalid');
    }
    const core = membership.routeProjection.targets.filter(
      (target) => target.dataRole === 'tenant_core/users'
    );
    const pii = membership.routeProjection.targets.filter(
      (target) => target.dataRole === 'tenant_pii'
    );
    if (
      membership.tenantId !== input.tenantId ||
      membership.accountId !== input.accountId ||
      membership.accountRouteGeneration !== input.routeGeneration ||
      core.length !== 1 ||
      pii.length !== 1 ||
      core[0].bindingRef !== input.stores.coreBindingRef ||
      pii[0].bindingRef !== input.stores.piiBindingRef ||
      core[0].residencyPartition !== pii[0].residencyPartition
    ) {
      throw new Error('aws_data_account_directory_route_invalid');
    }
  }

  function entry(
    checked: ReturnType<typeof checkedRow>,
    stores: Stores
  ): RuntimeAccountDirectoryEntry {
    return {
      id: checked.row.id,
      legacyUserId: checked.legacyUserId,
      tenantId: checked.row.tenant_id,
      accountType: checked.row.account_type,
      lifecycleState: checked.row.lifecycle_state,
      displayLabel: checked.row.display_label ?? null,
      createdAt: checked.createdAt,
      coreBindingRef: stores.coreBindingRef,
      piiBindingRef: stores.piiBindingRef,
      coreDb: stores.core,
      piiDb: stores.pii,
    };
  }

  async function piiOwnerExists(stores: Stores, tenantId: string, legacyUserId: string) {
    const owner = await stores.pii.queryOne<{ owner_id: string }>(
      `SELECT user_id AS owner_id FROM account_pii_records
        WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active' LIMIT 1`,
      [tenantId, legacyUserId]
    );
    return owner?.owner_id === legacyUserId;
  }

  async function findByEmail(tenantId: string, email: string, stores: Stores) {
    let membership: ResolvedLookupMembership;
    try {
      ({ membership } = await deps.resolveMembership({
        tenantId,
        indexKind: 'email_exact',
        identifier: email,
      }));
    } catch (error) {
      // No Lookup entry: nothing found, as the cross-shard search. Ambiguity stays an error.
      if (error instanceof Error && error.message === 'account_data_route_not_found') return [];
      throw error;
    }
    const row = await stores.core.queryOne<DirectoryAccountRow>(
      `SELECT ${ACCOUNT_COLUMNS}
         FROM identity_accounts
        WHERE tenant_id = ? AND id = ? AND ${ADMIN_VIEW_STATE_CLAUSE}
          AND directory_publication_state = 'active'
        LIMIT 1`,
      [tenantId, membership.accountId]
    );
    if (!row) return [];
    // Before the user-row checks: an email may belong to a non-user account (no legacy user id),
    // which the users list simply does not find, as the cross-shard search.
    if (row.account_type !== 'user') return [];
    const checked = checkedRow(row, tenantId);
    await verifiedRoute({
      tenantId,
      accountId: checked.row.id,
      routeGeneration: checked.routeGeneration,
      stores,
    });
    // An email has nothing else to match: without its PII owner row the account is not found.
    if (!(await piiOwnerExists(stores, tenantId, checked.legacyUserId))) return [];
    return [entry(checked, stores)];
  }

  async function findByUserId(tenantId: string, identifier: string, stores: Stores) {
    const accountId = identifier.startsWith('account:') ? identifier : `account:${identifier}`;
    const rows = await stores.core.query<DirectoryAccountRow>(
      `SELECT ${ACCOUNT_COLUMNS}
         FROM identity_accounts
        WHERE tenant_id = ? AND (id = ? OR user_id = ?) AND ${ADMIN_VIEW_STATE_CLAUSE}
          AND directory_publication_state = 'active'
        LIMIT 2`,
      [tenantId, accountId, identifier]
    );
    if (rows.length === 0) return [];
    if (rows.length !== 1) throw new Error('aws_data_account_directory_search_ambiguous');
    const row = rows[0];
    if (row.account_type !== 'user' || row.user_id !== identifier) return [];
    const checked = checkedRow(row, tenantId);
    await verifiedRoute({
      tenantId,
      accountId: checked.row.id,
      routeGeneration: checked.routeGeneration,
      stores,
    });
    if (!(await piiOwnerExists(stores, tenantId, checked.legacyUserId))) {
      throw new Error('aws_data_account_directory_pii_owner_invalid');
    }
    return [entry(checked, stores)];
  }

  /**
   * The cross-shard `findAdminContacts` on the one store: per id, the account whose id or legacy
   * user id is that id in the admin view (two such rows are ambiguous and fail), kept only when it
   * is a user whose legacy user id is exactly the id, its route verifies, and its PII owner row
   * exists. Anything else is absent.
   */
  async function findContacts(tenantId: string, userIds: readonly string[], stores: Stores) {
    const candidates = new Map<string, DirectoryAccountRow[]>();
    for (let offset = 0; offset < userIds.length; offset += CONTACT_ID_BATCH) {
      const ids = userIds.slice(offset, offset + CONTACT_ID_BATCH);
      const placeholders = ids.map(() => '?').join(', ');
      const rows = await stores.core.query<DirectoryAccountRow>(
        `SELECT ${ACCOUNT_COLUMNS}
           FROM identity_accounts
          WHERE tenant_id = ?
            AND (id IN (${placeholders}) OR user_id IN (${placeholders}))
            AND ${ADMIN_VIEW_STATE_CLAUSE}
            AND directory_publication_state = 'active'`,
        [tenantId, ...ids.map(accountIdOf), ...ids]
      );
      for (const row of rows) {
        for (const id of ids) {
          if (row.id !== accountIdOf(id) && row.user_id !== id) continue;
          const matches = candidates.get(id) ?? [];
          matches.push(row);
          candidates.set(id, matches);
        }
      }
    }
    const found = new Map<string, ReturnType<typeof checkedRow>>();
    for (const [id, matches] of candidates) {
      if (matches.length !== 1) throw new Error('aws_data_account_directory_search_ambiguous');
      const row = matches[0];
      if (row.tenant_id !== tenantId) throw new Error('aws_data_account_directory_row_invalid');
      if (row.account_type !== 'user' || row.user_id !== id) continue;
      const checked = checkedRow(row, tenantId);
      await verifiedRoute({
        tenantId,
        accountId: checked.row.id,
        routeGeneration: checked.routeGeneration,
        stores,
      });
      found.set(id, checked);
    }
    const ids = [...found.keys()];
    const owners = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += CONTACT_ID_BATCH) {
      const chunk = ids.slice(offset, offset + CONTACT_ID_BATCH);
      const rows = await stores.pii.query<{ owner_id: string }>(
        `SELECT DISTINCT user_id AS owner_id FROM account_pii_records
          WHERE tenant_id = ? AND lifecycle_state = 'active'
            AND user_id IN (${chunk.map(() => '?').join(', ')})`,
        [tenantId, ...chunk]
      );
      for (const row of rows) owners.add(row.owner_id);
    }
    // No PII owner row: the account has no contact to show, so it is absent, as cross-shard.
    return [...found].filter(([id]) => owners.has(id)).map(([, checked]) => entry(checked, stores));
  }

  return {
    async findAdminContacts(input) {
      const stores = singleStores(deps.requireTenant(input.tenantId));
      const userIds = [...new Set(input.userIds)];
      if (userIds.length > MAX_CONTACT_IDS || userIds.some((id) => !isValidPersistedUserId(id))) {
        throw new Error('aws_data_account_directory_search_invalid');
      }
      return userIds.length ? findContacts(input.tenantId, userIds, stores) : [];
    },
    async listAccountStores(input) {
      const stores = singleStores(deps.requireTenant(input.tenantId));
      return [
        {
          coreBindingRef: stores.coreBindingRef,
          piiBindingRef: stores.piiBindingRef,
          coreDb: stores.core,
          piiDb: stores.pii,
        },
      ];
    },
    async listAdminUsers(input) {
      const stores = singleStores(deps.requireTenant(input.tenantId));
      if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_LIMIT) {
        throw new Error('aws_data_account_directory_limit_invalid');
      }
      const after = input.after;
      if (
        after !== null &&
        (!Number.isSafeInteger(after.createdAt) ||
          after.createdAt < 0 ||
          typeof after.id !== 'string' ||
          !POSITION_ID.test(after.id))
      ) {
        throw new Error('aws_data_account_directory_position_invalid');
      }
      const rows = await stores.core.query<DirectoryAccountRow>(
        `SELECT ${ACCOUNT_COLUMNS}
           FROM identity_accounts
          WHERE tenant_id = ?
            AND account_type = ?
            AND ${LIST_STATE_CLAUSE}
            AND directory_publication_state = 'active'
            ${after ? 'AND (created_at < ? OR (created_at = ? AND id < ?))' : ''}
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
        [
          input.tenantId,
          'user',
          ...(after ? [after.createdAt, after.createdAt, after.id] : []),
          input.limit + 1,
        ]
      );
      if (rows.length > input.limit + 1) {
        throw new Error('aws_data_account_directory_page_invalid');
      }
      // Every row read is checked, the look-ahead one too, as the cross-shard listing does.
      const checked = rows.map((row) => checkedRow(row, input.tenantId));
      for (const value of checked) {
        await verifiedRoute({
          tenantId: input.tenantId,
          accountId: value.row.id,
          routeGeneration: value.routeGeneration,
          stores,
        });
      }
      return {
        entries: checked.slice(0, input.limit).map((value) => entry(value, stores)),
        hasMore: checked.length > input.limit,
      };
    },
    async findAdminUser(input) {
      const stores = singleStores(deps.requireTenant(input.tenantId));
      const identifier = input.identifier.trim();
      if (identifier === '' || identifier.length > MAX_SEARCH_LENGTH) {
        throw new Error('aws_data_account_directory_search_invalid');
      }
      return identifier.includes('@')
        ? findByEmail(input.tenantId, identifier, stores)
        : findByUserId(input.tenantId, identifier, stores);
    },
  };
}
