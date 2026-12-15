import type { DatabaseAdapter, DatabaseSource } from '../../db';
import { ensureDatabaseAdapter } from '../../db';
import { parsePiiJsonObject } from '../../repositories/pii/account-pii-record';
import {
  parseStoredCustomFieldsJson,
  serializeStoredCustomFieldsJson,
  type StoredCustomFieldEntry,
} from './non-pii-storage';

const DEFAULT_PII_BATCH_SIZE = 500;

export interface NonPiiFieldUsageRow {
  fieldName: string;
  count: number;
}

export interface DeleteStoredCustomClaimDataParams {
  db: DatabaseSource;
  dbPii?: DatabaseSource | null;
  tenantId: string;
  fieldKey: string;
  isPii: boolean;
  updatedAt?: number;
  piiBatchSize?: number;
}

export interface RenameStoredCustomClaimDataParams {
  db: DatabaseSource;
  dbPii?: DatabaseSource | null;
  tenantId: string;
  oldKey: string;
  newKey: string;
  isPii: boolean;
  updatedAt?: number;
  piiBatchSize?: number;
}

export interface StoredCustomClaimMutationResult {
  affectedUsers: number;
  processedUsers: number;
  failedUsers: number;
}

export async function countUsersWithNonPiiCustomClaimData(
  db: DatabaseSource,
  tenantId: string
): Promise<number> {
  const adapter = ensureDatabaseAdapter(db, 'custom-claims-storage-admin-core');
  const result = await adapter.query<{ count: number | string }>(
    `SELECT COUNT(*) as count
       FROM identity_accounts
      WHERE tenant_id = ?
        AND user_id IS NOT NULL
        AND custom_fields_json IS NOT NULL
        AND custom_fields_json != '{}'`,
    [tenantId]
  );
  return Number(result[0]?.count) || 0;
}

export async function countUsersWithPiiCustomClaimData(
  dbPii: DatabaseSource,
  tenantId: string
): Promise<number> {
  const piiAdapter = ensureDatabaseAdapter(dbPii, 'custom-claims-storage-admin-pii');
  const result = await piiAdapter.query<{ count: number | string }>(
    `SELECT COUNT(*) as count
       FROM account_pii_records
      WHERE tenant_id = ?
        AND lifecycle_state = 'active'
        AND custom_attributes_json IS NOT NULL
        AND custom_attributes_json != '{}'`,
    [tenantId]
  );
  return Number(result[0]?.count) || 0;
}

export async function listNonPiiFieldUsage(
  db: DatabaseSource,
  tenantId: string
): Promise<NonPiiFieldUsageRow[]> {
  const adapter = ensureDatabaseAdapter(db, 'custom-claims-storage-admin-core');
  const counts = new Map<string, number>();
  let afterUser = '';
  for (;;) {
    const rows = await adapter.query<{ user_id: string; custom_fields_json: string | null }>(
      `SELECT user_id, custom_fields_json
         FROM identity_accounts
        WHERE tenant_id = ?
          AND user_id IS NOT NULL
          AND custom_fields_json IS NOT NULL
          AND custom_fields_json != '{}'
          AND user_id > ?
        ORDER BY user_id
        LIMIT ${HELD_PAGE}`,
      [tenantId, afterUser]
    );
    for (const row of rows) {
      const entries = parseStoredCustomFieldsJson(row.custom_fields_json);
      for (const fieldName of Object.keys(entries)) {
        counts.set(fieldName, (counts.get(fieldName) ?? 0) + 1);
      }
    }
    if (rows.length < HELD_PAGE) break;
    afterUser = rows[rows.length - 1].user_id;
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([fieldName, count]) => ({ fieldName, count }));
}

export async function countUsersWithNonPiiFieldData(
  db: DatabaseSource,
  tenantId: string,
  fieldKey: string
): Promise<number> {
  const adapter = ensureDatabaseAdapter(db, 'custom-claims-storage-admin-core');
  let count = 0;
  let afterUser = '';
  for (;;) {
    const rows = await adapter.query<{ user_id: string; custom_fields_json: string | null }>(
      `SELECT user_id, custom_fields_json
         FROM identity_accounts
        WHERE tenant_id = ?
          AND user_id IS NOT NULL
          AND custom_fields_json IS NOT NULL
          AND custom_fields_json != '{}'
          AND user_id > ?
        ORDER BY user_id
        LIMIT ${HELD_PAGE}`,
      [tenantId, afterUser]
    );
    for (const row of rows) {
      const entries = parseStoredCustomFieldsJson(row.custom_fields_json);
      if (Object.prototype.hasOwnProperty.call(entries, fieldKey)) {
        count += 1;
      }
    }
    if (rows.length < HELD_PAGE) break;
    afterUser = rows[rows.length - 1].user_id;
  }
  return count;
}

/** Rows read per page while looking for held values (bounded statements, bounded memory). */
const HELD_PAGE = 500;
/**
 * Pages read at most in one store: past this the answer is incomplete and the caller refuses
 * (it cannot tell that no held value is left out). 200 pages are 100,000 rows.
 */
const HELD_MAX_PAGES = 200;

/** The held values found, and whether every row of the attribute was read. */
export interface HeldValuesResult {
  counts: Map<string, number>;
  complete: boolean;
}

/**
 * The values users hold in a non-PII attribute that `allowed` does not contain, with how many
 * users hold each: at most `limit` values, or exactly the values in `only` (to count values found
 * elsewhere, such as in another store). A single value is stored as it is, several as a JSON
 * array (write-validator); a user has one row per attribute, so a value counts once per row. Reads
 * page by page and keeps one number per value, so memory stays bounded; it stops after `maxPages` pages
 * (the result is then incomplete).
 */
export async function findHeldNonPiiValuesOutside(
  db: DatabaseSource,
  tenantId: string,
  fieldKey: string,
  allowed: readonly string[],
  cardinality: 'single' | 'multi',
  options: { limit?: number; only?: readonly string[]; maxPages?: number } = {}
): Promise<HeldValuesResult> {
  const maxPages = options.maxPages ?? HELD_MAX_PAGES;
  const adapter = ensureDatabaseAdapter(db, 'custom-claims-storage-admin-core');
  const allowedSet = new Set(allowed);
  const only = options.only ? new Set(options.only) : null;
  const limit = only ? Number.POSITIVE_INFINITY : (options.limit ?? 20);
  const counts = new Map<string, number>();
  const take = (value: unknown, users: number) => {
    if (typeof value !== 'string' || value === '' || allowedSet.has(value)) return;
    if (only && !only.has(value)) return;
    if (!counts.has(value) && counts.size >= limit) return;
    counts.set(value, (counts.get(value) ?? 0) + users);
  };
  let afterUser = '';
  for (let page = 0; ; page++) {
    if (page >= maxPages) return { counts, complete: false };
    const rows = await adapter.query<{ user_id: string; custom_fields_json: string | null }>(
      `SELECT user_id, custom_fields_json
         FROM identity_accounts
        WHERE tenant_id = ?
          AND user_id IS NOT NULL
          AND custom_fields_json IS NOT NULL
          AND custom_fields_json != '{}'
          AND user_id > ?
        ORDER BY user_id
        LIMIT ${HELD_PAGE}`,
      [tenantId, afterUser]
    );
    for (const row of rows) {
      const entry = parseStoredCustomFieldsJson(row.custom_fields_json)[fieldKey];
      if (!entry) continue;
      if (cardinality === 'single') {
        take(entry.value, 1);
      } else {
        let held: unknown;
        try {
          held = JSON.parse(entry.value);
        } catch {
          held = entry.value;
        }
        for (const value of new Set(Array.isArray(held) ? held : [held])) take(value, 1);
      }
    }
    if (rows.length < HELD_PAGE) break;
    afterUser = rows[rows.length - 1].user_id;
  }
  return { counts, complete: true };
}

export async function countUsersWithPiiFieldData(
  dbPii: DatabaseSource,
  tenantId: string,
  fieldKey: string
): Promise<number> {
  const piiAdapter = ensureDatabaseAdapter(dbPii, 'custom-claims-storage-admin-pii');
  let count = 0;
  let afterUser = '';
  for (;;) {
    const rows = await piiAdapter.query<{ user_id: string; custom_attributes_json: string | null }>(
      `SELECT user_id, custom_attributes_json
         FROM account_pii_records
        WHERE tenant_id = ?
          AND lifecycle_state = 'active'
          AND custom_attributes_json IS NOT NULL
          AND custom_attributes_json != '{}'
          AND user_id > ?
        ORDER BY user_id
        LIMIT ${HELD_PAGE}`,
      [tenantId, afterUser]
    );
    for (const row of rows) {
      const attrs = parsePiiJsonObject(row.custom_attributes_json);
      if (Object.prototype.hasOwnProperty.call(attrs, fieldKey) && attrs[fieldKey] !== null) {
        count += 1;
      }
    }
    if (rows.length < HELD_PAGE) break;
    afterUser = rows[rows.length - 1].user_id;
  }
  return count;
}

export async function deleteStoredCustomClaimData(
  params: DeleteStoredCustomClaimDataParams
): Promise<StoredCustomClaimMutationResult> {
  const {
    db,
    dbPii = null,
    tenantId,
    fieldKey,
    isPii,
    updatedAt = Math.floor(Date.now() / 1000),
    piiBatchSize = DEFAULT_PII_BATCH_SIZE,
  } = params;

  if (!isPii) {
    const adapter = ensureDatabaseAdapter(db, 'custom-claims-storage-admin-core');
    let affectedUsers = 0;
    let processedUsers = 0;
    let failedUsers = 0;
    let lastUserId = '';
    while (true) {
      const batch = await adapter.query<{
        id: string;
        user_id: string;
        custom_fields_json: string;
      }>(
        `SELECT id, user_id, custom_fields_json
           FROM identity_accounts
          WHERE tenant_id = ?
            AND user_id IS NOT NULL
            AND custom_fields_json IS NOT NULL
            AND custom_fields_json != '{}'
            AND user_id > ?
          ORDER BY user_id
          LIMIT ?`,
        [tenantId, lastUserId, piiBatchSize]
      );
      if (batch.length === 0) break;
      for (const row of batch) {
        try {
          const changed = await rewriteCustomFieldsCas(adapter, tenantId, row, (entries) => {
            if (!Object.prototype.hasOwnProperty.call(entries, fieldKey)) return false;
            delete entries[fieldKey];
            return true;
          });
          if (changed) affectedUsers += 1;
        } catch {
          failedUsers += 1;
        }
      }
      processedUsers += batch.length;
      lastUserId = batch[batch.length - 1].user_id;
      if (batch.length < piiBatchSize) break;
    }
    return {
      affectedUsers,
      processedUsers,
      failedUsers,
    };
  }

  if (!dbPii) {
    throw new Error('PII storage is not available');
  }

  const piiAdapter = ensureDatabaseAdapter(dbPii, 'custom-claims-storage-admin-pii');
  let affectedUsers = 0;
  let processedUsers = 0;
  let failedUsers = 0;
  let lastProcessedId = '';

  while (true) {
    const batch = await piiAdapter.query<{
      account_id: string;
      user_id: string;
      custom_attributes_json: string;
    }>(
      `SELECT account_id, user_id, custom_attributes_json
         FROM account_pii_records
        WHERE tenant_id = ?
          AND lifecycle_state = 'active'
          AND custom_attributes_json IS NOT NULL
          AND custom_attributes_json != '{}'
          AND user_id > ?
        ORDER BY user_id
        LIMIT ?`,
      [tenantId, lastProcessedId, piiBatchSize]
    );

    if (batch.length === 0) {
      break;
    }

    for (const user of batch) {
      try {
        const attrs = JSON.parse(user.custom_attributes_json) as Record<string, unknown>;
        if (fieldKey in attrs) {
          delete attrs[fieldKey];
          await piiAdapter.execute(
            `UPDATE account_pii_records
                SET custom_attributes_json = ?,
                    version = version + 1,
                    updated_at = ?
              WHERE tenant_id = ?
                AND account_id = ?
                AND lifecycle_state = 'active'`,
            [JSON.stringify(attrs), updatedAt, tenantId, user.account_id]
          );
          affectedUsers++;
        }
      } catch {
        failedUsers++;
      }
    }

    processedUsers += batch.length;
    lastProcessedId = batch[batch.length - 1].user_id;
    if (batch.length < piiBatchSize) {
      break;
    }
  }

  return {
    affectedUsers,
    processedUsers,
    failedUsers,
  };
}

export async function renameStoredCustomClaimData(
  params: RenameStoredCustomClaimDataParams
): Promise<StoredCustomClaimMutationResult> {
  const {
    db,
    dbPii = null,
    tenantId,
    oldKey,
    newKey,
    isPii,
    updatedAt = Math.floor(Date.now() / 1000),
    piiBatchSize = DEFAULT_PII_BATCH_SIZE,
  } = params;

  if (!isPii) {
    const adapter = ensureDatabaseAdapter(db, 'custom-claims-storage-admin-core');
    let affectedUsers = 0;
    let processedUsers = 0;
    let failedUsers = 0;
    let lastUserId = '';
    while (true) {
      const batch = await adapter.query<{
        id: string;
        user_id: string;
        custom_fields_json: string;
      }>(
        `SELECT id, user_id, custom_fields_json
           FROM identity_accounts
          WHERE tenant_id = ?
            AND user_id IS NOT NULL
            AND custom_fields_json IS NOT NULL
            AND custom_fields_json != '{}'
            AND user_id > ?
          ORDER BY user_id
          LIMIT ?`,
        [tenantId, lastUserId, piiBatchSize]
      );
      if (batch.length === 0) break;
      for (const row of batch) {
        try {
          const changed = await rewriteCustomFieldsCas(adapter, tenantId, row, (entries) => {
            if (
              !Object.prototype.hasOwnProperty.call(entries, oldKey) ||
              Object.prototype.hasOwnProperty.call(entries, newKey)
            )
              return false;
            entries[newKey] = entries[oldKey];
            delete entries[oldKey];
            return true;
          });
          if (changed) affectedUsers += 1;
        } catch {
          failedUsers += 1;
        }
      }
      processedUsers += batch.length;
      lastUserId = batch[batch.length - 1].user_id;
      if (batch.length < piiBatchSize) break;
    }
    return {
      affectedUsers,
      processedUsers,
      failedUsers,
    };
  }

  if (!dbPii) {
    throw new Error('PII storage is not available');
  }

  const piiAdapter = ensureDatabaseAdapter(dbPii, 'custom-claims-storage-admin-pii');
  let affectedUsers = 0;
  let processedUsers = 0;
  let failedUsers = 0;
  let lastProcessedId = '';

  while (true) {
    const batch = await piiAdapter.query<{
      account_id: string;
      user_id: string;
      custom_attributes_json: string;
    }>(
      `SELECT account_id, user_id, custom_attributes_json
         FROM account_pii_records
        WHERE tenant_id = ?
          AND lifecycle_state = 'active'
          AND custom_attributes_json IS NOT NULL
          AND custom_attributes_json != '{}'
          AND user_id > ?
        ORDER BY user_id
        LIMIT ?`,
      [tenantId, lastProcessedId, piiBatchSize]
    );

    if (batch.length === 0) {
      break;
    }

    for (const user of batch) {
      try {
        const attrs = JSON.parse(user.custom_attributes_json) as Record<string, unknown>;
        if (oldKey in attrs && !(newKey in attrs)) {
          attrs[newKey] = attrs[oldKey];
          delete attrs[oldKey];
          await piiAdapter.execute(
            `UPDATE account_pii_records
                SET custom_attributes_json = ?,
                    version = version + 1,
                    updated_at = ?
              WHERE tenant_id = ?
                AND account_id = ?
                AND lifecycle_state = 'active'`,
            [JSON.stringify(attrs), updatedAt, tenantId, user.account_id]
          );
          affectedUsers++;
        }
      } catch {
        failedUsers++;
      }
    }

    processedUsers += batch.length;
    lastProcessedId = batch[batch.length - 1].user_id;
    if (batch.length < piiBatchSize) {
      break;
    }
  }

  return {
    affectedUsers,
    processedUsers,
    failedUsers,
  };
}

/** Rewrites of a row whose value changed in between before the bulk rewrite gives up on it. */
const CUSTOM_FIELDS_CAS_ATTEMPTS = 3;

/**
 * One account's bulk custom-fields rewrite, as a CAS on the value read (K2/K3): it applies only
 * while `custom_fields_json` is still that value and the account is not being deleted or deleted.
 * A value changed in between is read again and rewritten (up to CUSTOM_FIELDS_CAS_ATTEMPTS); a
 * removed account is left as it is. Returns whether this call changed the row.
 */
async function rewriteCustomFieldsCas(
  adapter: DatabaseAdapter,
  tenantId: string,
  row: { id: string; custom_fields_json: string },
  rewrite: (entries: Record<string, StoredCustomFieldEntry>) => boolean
): Promise<boolean> {
  let current: string | null = row.custom_fields_json;
  for (let attempt = 0; attempt < CUSTOM_FIELDS_CAS_ATTEMPTS && current !== null; attempt++) {
    const entries = parseStoredCustomFieldsJson(current);
    if (!rewrite(entries)) return false;
    const result = await adapter.execute(
      `UPDATE identity_accounts
          SET custom_fields_json = ?
        WHERE tenant_id = ? AND id = ? AND custom_fields_json = ?
          AND lifecycle_state NOT IN ('deleting', 'deleted')`,
      [serializeStoredCustomFieldsJson(entries), tenantId, row.id, current]
    );
    if (result.rowsAffected === 1) return true;
    const reread = await adapter.queryOne<{ custom_fields_json: string | null }>(
      `SELECT custom_fields_json FROM identity_accounts
        WHERE tenant_id = ? AND id = ? AND lifecycle_state NOT IN ('deleting', 'deleted')`,
      [tenantId, row.id]
    );
    current = reread?.custom_fields_json ?? null;
  }
  return false;
}
