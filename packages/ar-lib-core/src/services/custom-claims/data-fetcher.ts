/**
 * User Custom Data Fetcher
 *
 * Fetches user custom field values from both PII and non-PII databases.
 * - Non-PII: user_custom_fields table (D1_CORE)
 * - PII: field-level identity_sensitive_values rows (D1_PII)
 */

import type { DatabaseAdapter, DatabaseSource } from '../../db';
import { ensureDatabaseAdapter, ensureOptionalDatabaseAdapter } from '../../db';
import { createLogger } from '../../utils/logger';
import type { CustomClaimSchema } from './resolver';
import { readUserCustomFields } from './non-pii-storage';

const log = createLogger().module('CUSTOM-CLAIMS-DATA-FETCHER');

/** Maximum field keys fetched per kind (each query is chunked within D1's 100 parameters) */
/** The most fields read of one store in one query; a fetch of more drops the rest. */
export const MAX_FIELDS_PER_QUERY = 200;

export class UserCustomDataFetcher {
  private coreAdapter: DatabaseAdapter;
  private piiAdapter: DatabaseAdapter | null;

  private strict: boolean;

  /**
   * `strict`: a value that cannot be read throws (for a caller that must not decide without it),
   * rather than being left out.
   */
  constructor(
    db: DatabaseSource,
    dbPii: DatabaseSource | null,
    options: { strict?: boolean } = {}
  ) {
    this.coreAdapter = ensureDatabaseAdapter(db, 'custom-claims-data-core');
    this.piiAdapter = ensureOptionalDatabaseAdapter(dbPii, 'custom-claims-data-pii');
    this.strict = options.strict === true;
  }

  /**
   * Fetch user custom data for the given schemas.
   * Returns a Map of field_key -> raw string value.
   */
  async fetch(
    tenantId: string,
    userId: string,
    schemas: CustomClaimSchema[]
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();

    const nonPiiKeys = schemas.filter((s) => !s.is_pii).map((s) => s.field_key);
    const piiKeys = schemas.filter((s) => s.is_pii).map((s) => s.field_key);
    // A strict reader is not left with part of what it asked for.
    if (this.strict) {
      if (nonPiiKeys.length > MAX_FIELDS_PER_QUERY || piiKeys.length > MAX_FIELDS_PER_QUERY) {
        throw new Error('custom_data_too_many_fields');
      }
      if (piiKeys.length > 0 && !this.piiAdapter) throw new Error('custom_data_pii_unavailable');
    }

    // Fetch non-PII data
    if (nonPiiKeys.length > 0) {
      const keysToFetch =
        nonPiiKeys.length > MAX_FIELDS_PER_QUERY
          ? (log.info('Non-PII field keys truncated', {
              total: nonPiiKeys.length,
              max: MAX_FIELDS_PER_QUERY,
              tenantId,
            }),
            nonPiiKeys.slice(0, MAX_FIELDS_PER_QUERY))
          : nonPiiKeys;

      try {
        const stored = await readUserCustomFields(this.coreAdapter, tenantId, userId);
        for (const key of keysToFetch) {
          const entry = stored[key];
          if (entry && entry.value !== null && entry.value !== undefined) {
            result.set(key, entry.value);
          }
        }
      } catch (error) {
        log.error('Failed to fetch non-PII custom data', { tenantId, userId }, error as Error);
        if (this.strict) throw error;
      }
    }

    // Fetch PII data from account_pii_records.custom_attributes_json
    if (piiKeys.length > 0 && this.piiAdapter) {
      const keysToFetch =
        piiKeys.length > MAX_FIELDS_PER_QUERY
          ? (log.info('PII field keys truncated', {
              total: piiKeys.length,
              max: MAX_FIELDS_PER_QUERY,
              tenantId,
            }),
            piiKeys.slice(0, MAX_FIELDS_PER_QUERY))
          : piiKeys;
      try {
        const row = await this.piiAdapter.queryOne<{ custom_attributes_json: unknown }>(
          `SELECT custom_attributes_json
             FROM account_pii_records
            WHERE tenant_id = ?
              AND user_id = ?
              AND lifecycle_state = 'active'
            LIMIT 1`,
          [tenantId, userId]
        );
        if (
          row &&
          row.custom_attributes_json !== null &&
          row.custom_attributes_json !== undefined
        ) {
          let parsed: unknown = row.custom_attributes_json;
          if (typeof parsed === 'string') {
            try {
              parsed = JSON.parse(parsed) as unknown;
            } catch {
              if (this.strict) throw new Error('custom_data_unreadable');
              parsed = null;
            }
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            if (this.strict) throw new Error('custom_data_unreadable');
          } else {
            const record = parsed as Record<string, unknown>;
            for (const key of keysToFetch) {
              if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
              const rawVal = record[key];
              if (rawVal === null || rawVal === undefined) continue;
              if (typeof rawVal === 'string') {
                result.set(key, rawVal);
              } else if (typeof rawVal === 'number' || typeof rawVal === 'boolean') {
                result.set(key, String(rawVal));
              } else {
                result.set(key, JSON.stringify(rawVal));
              }
            }
          }
        }
      } catch (error) {
        log.error('Failed to fetch PII custom data', { tenantId }, error as Error);
        if (this.strict) throw error;
      }
    }

    return result;
  }
}
