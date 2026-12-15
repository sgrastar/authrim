import type { KVNamespace } from '@cloudflare/workers-types';
import type { DatabaseSource } from '../../db';
import { ensureDatabaseAdapter, ensureOptionalDatabaseAdapter } from '../../db';
import type { UserLifecycleState } from './user-lifecycle';
import { setUserLifecycleState } from './user-lifecycle';
import type { AccountLifecycleAudit } from '../account-lifecycle/audit';
import { SchemaLoader } from './schema-loader';
import type { MissingRequiredCustomClaim } from './write-validator';
import { collectMissingRequiredCustomClaims } from './write-validator';
import { parseStoredCustomFieldsJson } from './non-pii-storage';
import { parsePiiJsonObject } from '../../repositories/pii/account-pii-record';

const USER_BATCH_SIZE = 25;

export interface RequiredCustomClaimViolationStatus {
  userId: string;
  lifecycleState: UserLifecycleState;
  missingRequiredFields: MissingRequiredCustomClaim[];
}

export interface GetRequiredCustomClaimViolationStatusesParams {
  db: DatabaseSource;
  dbPii?: DatabaseSource | null;
  schemaDb?: DatabaseSource;
  stateDb?: DatabaseSource;
  cache?: KVNamespace | null;
  tenantId: string;
  userIds: string[];
  syncLifecycleState?: boolean;
  /** Required with syncLifecycleState: the audit each lifecycle change co-commits. */
  lifecycleAudit?: AccountLifecycleAudit;
}

export interface GetRequiredCustomClaimViolationStatusesResult {
  requiredSchemaCount: number;
  users: RequiredCustomClaimViolationStatus[];
}

function requireLifecycleAudit(audit: AccountLifecycleAudit | undefined): AccountLifecycleAudit {
  if (!audit) throw new Error('account_lifecycle_audit_unavailable');
  return audit;
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }

  return chunks;
}

function createUserValueMap(userIds: string[]): Map<string, Map<string, string>> {
  return new Map(userIds.map((userId) => [userId, new Map<string, string>()] as const));
}

export async function getRequiredCustomClaimViolationStatuses(
  params: GetRequiredCustomClaimViolationStatusesParams
): Promise<GetRequiredCustomClaimViolationStatusesResult> {
  const {
    db,
    dbPii = null,
    schemaDb = db,
    stateDb = schemaDb,
    cache = null,
    tenantId,
    userIds,
    syncLifecycleState = false,
  } = params;
  const coreAdapter = ensureDatabaseAdapter(db, 'custom-claims-violations-core');
  const piiAdapter = ensureOptionalDatabaseAdapter(dbPii, 'custom-claims-violations-pii');

  if (userIds.length === 0) {
    return { requiredSchemaCount: 0, users: [] };
  }

  const schemas = await new SchemaLoader(schemaDb, cache).loadActiveSchemas(tenantId);
  const requiredSchemas = schemas.filter((schema) => schema.is_required === 1);

  if (requiredSchemas.length === 0) {
    const users = userIds.map((userId) => ({
      userId,
      lifecycleState: 'active' as const,
      missingRequiredFields: [],
    }));

    if (syncLifecycleState) {
      for (const user of users) {
        await setUserLifecycleState({
          db: stateDb,
          tenantId,
          userId: user.userId,
          lifecycleState: user.lifecycleState,
          lifecycleAudit: requireLifecycleAudit(params.lifecycleAudit),
        });
      }
    }

    return {
      requiredSchemaCount: 0,
      users,
    };
  }

  const nonPiiKeys = requiredSchemas
    .filter((schema) => schema.is_pii !== 1)
    .map((schema) => schema.field_key);
  const piiKeys = requiredSchemas
    .filter((schema) => schema.is_pii === 1)
    .map((schema) => schema.field_key);
  const results: RequiredCustomClaimViolationStatus[] = [];

  for (const userIdBatch of chunk(userIds, USER_BATCH_SIZE)) {
    const userValueMap = createUserValueMap(userIdBatch);

    if (nonPiiKeys.length > 0) {
      const userPlaceholders = userIdBatch.map(() => '?').join(', ');
      const wantedKeys = new Set(nonPiiKeys);
      const rows = await coreAdapter.query<{
        user_id: string;
        custom_fields_json: string | null;
      }>(
        `SELECT user_id, custom_fields_json
           FROM identity_accounts
          WHERE tenant_id = ? AND user_id IN (${userPlaceholders})`,
        [tenantId, ...userIdBatch]
      );

      for (const row of rows) {
        const entries = parseStoredCustomFieldsJson(row.custom_fields_json);
        for (const [fieldName, entry] of Object.entries(entries)) {
          if (!wantedKeys.has(fieldName) || !entry.value) {
            continue;
          }
          userValueMap.get(row.user_id)?.set(fieldName, entry.value);
        }
      }
    }

    if (piiKeys.length > 0 && piiAdapter) {
      const userPlaceholders = userIdBatch.map(() => '?').join(', ');
      const rows = await piiAdapter.query<{
        user_id: string;
        custom_attributes_json: unknown;
      }>(
        `SELECT user_id, custom_attributes_json
           FROM account_pii_records
          WHERE tenant_id = ?
            AND user_id IN (${userPlaceholders})
            AND lifecycle_state = 'active'`,
        [tenantId, ...userIdBatch]
      );

      for (const row of rows) {
        const userValues = userValueMap.get(row.user_id);
        if (!userValues) continue;
        const attrs = parsePiiJsonObject(row.custom_attributes_json);
        for (const fieldKey of piiKeys) {
          if (!Object.prototype.hasOwnProperty.call(attrs, fieldKey)) continue;
          const rawVal = attrs[fieldKey];
          if (rawVal === null || rawVal === undefined) continue;
          const strVal =
            typeof rawVal === 'string'
              ? rawVal
              : typeof rawVal === 'number' || typeof rawVal === 'boolean'
                ? String(rawVal)
                : JSON.stringify(rawVal);
          userValues.set(fieldKey, strVal);
        }
      }
    }

    for (const userId of userIdBatch) {
      const values = userValueMap.get(userId) ?? new Map<string, string>();
      const missingRequiredFields = collectMissingRequiredCustomClaims(requiredSchemas, values);
      const lifecycleState: UserLifecycleState =
        missingRequiredFields.length > 0 ? 'incomplete' : 'active';

      if (syncLifecycleState) {
        await setUserLifecycleState({
          db: stateDb,
          tenantId,
          userId,
          lifecycleState,
          lifecycleAudit: requireLifecycleAudit(params.lifecycleAudit),
        });
      }

      results.push({
        userId,
        lifecycleState,
        missingRequiredFields,
      });
    }
  }

  return {
    requiredSchemaCount: requiredSchemas.length,
    users: results,
  };
}
