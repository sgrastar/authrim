import { readMigrationSource } from '../../../../../test/helpers/migration-source.mjs';

import { describe, expect, it } from 'vitest';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

const D1 = new URL('../../../../../migrations/core/d1/', import.meta.url);
const POSTGRES = new URL('../../../../../migrations/core/postgresql/', import.meta.url);

async function columns(
  adapter: ReturnType<typeof sqliteAdapter>['adapter'],
  table: string
): Promise<Map<string, Column>> {
  const rows = await adapter.query<Column>(`PRAGMA table_info('${table}')`);
  return new Map(rows.map((row) => [row.name, row]));
}

describe('statement consent split foundation & consolidated core schema', () => {
  it('retains hash and generation columns without cross-plane record foreign keys', async () => {
    const fixture = sqliteAdapter('core');
    const database = fixture.db as { close(): void };
    try {
      const { adapter } = fixture;
      expect((await columns(adapter, 'user_consent_records')).get('content_hash')).toMatchObject({
        type: 'TEXT',
        notnull: 0,
        dflt_value: null,
      });
      expect((await columns(adapter, 'user_consent_records')).get('revision')).toMatchObject({
        type: 'INTEGER',
        notnull: 1,
        dflt_value: '1',
      });
      expect((await columns(adapter, 'core_audit_events')).get('payload_json')).toMatchObject({
        type: 'TEXT',
        notnull: 1,
        dflt_value: "'{}'",
      });

      const statements = await columns(adapter, 'consent_statements');
      for (const name of ['definition_generation', 'closed_generation']) {
        expect(statements.get(name)).toMatchObject({
          type: 'INTEGER',
          notnull: 1,
          dflt_value: '0',
        });
      }
      expect(statements.get('retired_at')).toMatchObject({ type: 'INTEGER', notnull: 0 });

      // A statement written by code that predates the columns still inserts and reads back 0/NULL.
      await adapter.execute(
        `INSERT INTO consent_statements(id,tenant_id,slug,created_at,updated_at) VALUES(?,?,?,?,?)`,
        ['s1', 't1', 's1', 1, 1]
      );
      expect(
        await adapter.queryOne(
          `SELECT definition_generation, closed_generation, retired_at FROM consent_statements WHERE id = ?`,
          ['s1']
        )
      ).toEqual({ definition_generation: 0, closed_generation: 0, retired_at: null });

      // Consolidated user_consent_records holds no foreign keys to metadata definition tables.
      const keys = await adapter.query<{ table: string }>(
        "PRAGMA foreign_key_list('user_consent_records')"
      );
      expect(keys).toEqual([]);
      expect(await adapter.query('PRAGMA foreign_key_check')).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('rejects a negative or non-numeric generation', async () => {
    const fixture = sqliteAdapter('core');
    const database = fixture.db as { close(): void };
    try {
      await expect(
        fixture.adapter.execute(
          `INSERT INTO consent_statements(id,tenant_id,slug,created_at,updated_at,definition_generation) VALUES(?,?,?,?,?,?)`,
          ['s2', 't1', 's2', 1, 1, -1]
        )
      ).rejects.toThrow(/CHECK/i);
    } finally {
      database.close();
    }
  });

  it('consolidates the PostgreSQL consent stream in 1:1 parity without triggers or client FKs', () => {
    const sql = readMigrationSource(POSTGRES, '008_consolidate_core_schema.sql');
    for (const table of [
      'consent_statements',
      'consent_statement_versions',
      'user_consent_records',
      'protocol_release_consents',
    ]) {
      expect(sql).toContain(`CREATE TABLE ${table} (`);
    }
    expect(sql).toContain('CREATE UNIQUE INDEX idx_csv_unique_current');
    expect(sql).toContain('localizations_json TEXT NOT NULL');
    expect(sql).not.toContain('CREATE TRIGGER statement_consent_');
    const recordBlock = sql.match(/CREATE TABLE user_consent_records \([\s\S]*?\n\);/u)?.[0] ?? '';
    expect(recordBlock).not.toBe('');
    expect(recordBlock).not.toMatch(
      /REFERENCES\s+(?:public\.)?"?(consent_statements|oauth_clients)"?/iu
    );
  });

  it('consolidates the D1 consent stream in 1:1 parity without triggers', () => {
    const sql = readMigrationSource(D1, '008_consolidate_core_schema.sql');
    for (const table of [
      'consent_statements',
      'consent_statement_versions',
      'user_consent_records',
      'protocol_release_consents',
    ]) {
      expect(sql).toContain(`CREATE TABLE ${table} (`);
    }
    expect(sql).toContain('CREATE UNIQUE INDEX idx_csv_unique_current');
    expect(sql).toContain('localizations_json TEXT NOT NULL');
    expect(sql).not.toContain('CREATE TRIGGER statement_consent_');
  });
});
