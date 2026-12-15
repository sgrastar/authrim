import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createDsqlGovernanceSchemaPlan } from './governance-schema';
import { createDsqlGroupBoundarySchemaPlan } from './group-input-mutations';

const clean = (sql: string) => sql.replace(/\s+/gu, ' ').trim();

/**
 * The consolidated core schema with the later constraint changes applied: 010 adds the
 * outbox kind 'credential_revocation' (it replaces the CHECK under the same name).
 */
function consolidatedCoreSchema(): string {
  const sql = readFileSync(
    new URL(
      '../../../../migrations/core/postgresql/008_consolidate_core_schema.sql',
      import.meta.url
    ),
    'utf8'
  );
  const later = readFileSync(
    new URL(
      '../../../../migrations/core/postgresql/010_end_user_credential_issuance.sql',
      import.meta.url
    ),
    'utf8'
  );
  const kinds = later.match(
    /core_event_outbox_outbox_kind_check CHECK \((outbox_kind IN \([^)]*\))\)/u
  )?.[1];
  if (!kinds) throw new Error('outbox kind change not found in 010');
  return sql.replace(
    /(outbox_kind TEXT COLLATE "C" NOT NULL CHECK \()outbox_kind IN \([^)]*\)/u,
    `$1${kinds}`
  );
}

describe('native protection schema contracts', () => {
  it('preserves consolidated core governance constraints and zero triggers', () => {
    const consolidated = consolidatedCoreSchema();
    const plan = createDsqlGovernanceSchemaPlan('authrim_core_test', 'authrim_events_test');
    const qualify = (sql: string) =>
      sql.replace(
        /\bCREATE TABLE (\w+)/u,
        (_, name: string) =>
          `CREATE TABLE "${name === 'core_audit_events' ? 'authrim_events_test' : 'authrim_core_test'}"."${name}"`
      );
    for (const table of plan.tables.filter(
      (table) => table.name !== 'authrim_governance_mutation_receipts'
    )) {
      const native = consolidated.match(
        new RegExp(`CREATE TABLE ${table.name} \\([\\s\\S]*?\\n\\);`, 'u')
      )?.[0];
      expect(native, table.name).toBeTruthy();
      expect(clean(table.sql)).toBe(clean(qualify(native!.slice(0, -1))));
    }
    expect(plan.fullRuntimeReady).toBe(false);
    expect(plan.forbiddenRuntimeEventPrivileges).toContain('DELETE');
    expect(plan.indexes.every((index) => index.sql.includes('INDEX ASYNC'))).toBe(true);
    expect(plan.indexes.some((index) => /\bDESC\b/iu.test(index.sql))).toBe(false);
  });

  it('preserves every consolidated index key, predicate and uniqueness contract', () => {
    const consolidated = consolidatedCoreSchema();
    const plan = createDsqlGovernanceSchemaPlan('authrim_core_test', 'authrim_events_test');
    expect(plan.indexes.length).toBeGreaterThanOrEqual(6);
    for (const index of plan.indexes) {
      const native = consolidated.match(
        new RegExp(`CREATE (?:UNIQUE )?INDEX ${index.name}\\s+ON [^;]+;`, 'u')
      )?.[0];
      expect(native, index.name).toBeTruthy();
      const targetSchema =
        index.table === 'core_audit_events' ? 'authrim_events_test' : 'authrim_core_test';
      const expected = clean(
        native!
          .replace(' INDEX ', ' INDEX ASYNC ')
          .replace(
            new RegExp(`ON ${index.table}\\(`, 'u'),
            `ON "${targetSchema}"."${index.table}" (`
          )
      );
      expect(clean(index.sql)).toBe(expected);
    }
  });

  it('requires separate event ownership and validates schema names', () => {
    expect(() => createDsqlGovernanceSchemaPlan('authrim_same', 'authrim_same')).toThrow(
      'event_schema_must_be_separate'
    );
    expect(() => createDsqlGovernanceSchemaPlan('public', 'authrim_events')).toThrow(
      'schema_invalid'
    );
    expect(() => createDsqlGroupBoundarySchemaPlan('authrim_x";DROP SCHEMA public')).toThrow(
      'schema_invalid'
    );
  });

  it('creates consolidated dynamic_group_evaluations for group boundaries', () => {
    const plan = createDsqlGroupBoundarySchemaPlan('authrim_groups');
    expect(plan.tables[0].name).toBe('dynamic_group_evaluations');
    expect(plan.tables[0].sql).toContain('PRIMARY KEY (tenant_id, eval_kind, eval_key)');
    expect(plan.indexes[0].sql).toContain('INDEX ASYNC');
  });
});
