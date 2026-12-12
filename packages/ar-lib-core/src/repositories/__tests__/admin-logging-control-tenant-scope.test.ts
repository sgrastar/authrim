import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { AdminLoggingControlRepository } from '../admin/admin-logging-control';

/**
 * The views behind the logging overview are installation-wide. A tenant administrator reaches
 * them too, so what is tenant data in them has to be narrowed in the query itself and filtered
 * to the caller's tenant before slicing.
 */

function recordingAdapter(destinationRows: Array<Record<string, unknown>> = []) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const adapter = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (sql.includes('overrides_json')) {
        return destinationRows;
      }
      return [];
    },
    async queryOne() {
      return null;
    },
  } as unknown as DatabaseAdapter;
  return { adapter, queries };
}

describe('AdminLoggingControlRepository tenant scope', () => {
  it('limits the critical assignments to the tenant when one is given', async () => {
    const { adapter, queries } = recordingAdapter([
      {
        id: 'dest-1',
        name: 'primary',
        health_status: 'healthy',
        overrides_json: JSON.stringify([
          {
            id: 'ov-a',
            tenant_id: 'tenant-a',
            log_type: 'audit',
            plane: 'archive',
            destination_id: 'dest-1',
            enabled: 1,
            managed_by: 'tenant',
            change_protection: 'confirm',
            updated_at: 1,
            version: 1,
          },
          {
            id: 'ov-b',
            tenant_id: 'tenant-b',
            log_type: 'audit',
            plane: 'archive',
            destination_id: 'dest-1',
            enabled: 1,
            managed_by: 'tenant',
            change_protection: 'confirm',
            updated_at: 1,
            version: 1,
          },
        ]),
      },
    ]);

    const result = await new AdminLoggingControlRepository(adapter).loadCriticalPolicy('tenant-a');

    const destinationsQuery = queries.find(({ sql }) => sql.includes('overrides_json'));
    expect(destinationsQuery?.sql).toContain("scope_type = 'tenant' AND scope_id = ?");
    expect(destinationsQuery?.params).toEqual(['tenant-a']);
    expect(result.assignments.map((item) => item.id)).toEqual(['ov-a']);
  });

  it('leaves the critical assignments unlimited for the platform', async () => {
    const { adapter, queries } = recordingAdapter();

    await new AdminLoggingControlRepository(adapter).loadCriticalPolicy();

    const destinationsQuery = queries.find(({ sql }) => sql.includes('overrides_json'));
    expect(destinationsQuery?.sql).not.toContain('scope_id = ?');
    expect(destinationsQuery?.params).toEqual([]);
  });

  it('limits the sensitive-detail assignments and index summary to the tenant', async () => {
    const { adapter, queries } = recordingAdapter();

    await new AdminLoggingControlRepository(adapter).loadSensitiveDetailPolicy('tenant-a');

    const destinationsQuery = queries.find(({ sql }) => sql.includes('overrides_json'));
    const index = queries.find(({ sql }) => sql.includes('FROM log_chunk_record_index'));
    expect(destinationsQuery?.params).toEqual(['tenant-a']);
    expect(index?.sql).toContain("WHERE index_kind = 'sensitive_detail'");
    expect(index?.sql).toContain('AND tenant_id = ?');
    expect(index?.params).toEqual(['tenant-a']);
  });

  it('narrows catalog repair candidates to the tenant key before the limit', async () => {
    const { adapter, queries } = recordingAdapter();

    await new AdminLoggingControlRepository(adapter).detectCatalogRepairFindings({
      now: 1,
      limit: 10,
      pendingTtlMs: 1,
      tenantKey: 'key-a',
    });

    expect(queries).toHaveLength(2);
    for (const { sql, params } of queries) {
      expect(sql).toMatch(/tenant_key = \?\s+ORDER BY[\s\S]*LIMIT \?/);
      expect(params).toEqual(['key-a', 10]);
    }
  });
});
