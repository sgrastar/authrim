import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { POSTGRES_RESTORE_EXTENSION_CONTRACTS } from '../postgres-restore-extension-contract';

/** Static parity check for consolidated statement-consent storage after v0.6.0 core consolidation. */
describe('statement consent consolidated schema restore contracts', () => {
  it('excludes dropped legacy statement-consent auxiliary tables', () => {
    for (const droppedTable of [
      'statement_consent_guards',
      'statement_consent_key_states',
      'statement_consent_operations',
      'statement_consent_admissions',
      'statement_consent_projection_jobs',
      'statement_consent_retention_permits',
      'consent_statement_localizations',
      'consent_item_history',
    ]) {
      expect(
        POSTGRES_RESTORE_EXTENSION_CONTRACTS.some((entry) => entry.table === droppedTable),
        droppedTable
      ).toBe(false);
    }
  });

  it('includes consolidated statement-consent tables with zero triggers or PG-only types', () => {
    for (const table of [
      'idempotency_records',
      'user_consent_records',
      'consent_statement_versions',
      'core_audit_events',
    ]) {
      const contract = POSTGRES_RESTORE_EXTENSION_CONTRACTS.find((entry) => entry.table === table);
      expect(contract, table).toBeDefined();
      expect(contract?.postgresBooleanColumns).toEqual([]);
      expect(contract?.postgresJsonbColumns).toEqual([]);
    }
  });

  it('defines zero triggers or functions in consolidated core PostgreSQL migration', async () => {
    const sql = await readFile(
      new URL(
        '../../../../../migrations/core/postgresql/008_consolidate_core_schema.sql',
        import.meta.url
      ),
      'utf8'
    );
    expect(sql).not.toMatch(/CREATE\s+(?:TRIGGER|FUNCTION)/iu);
  });
});
