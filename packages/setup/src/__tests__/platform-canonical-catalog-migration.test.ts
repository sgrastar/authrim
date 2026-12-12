import {
  readCurrentStreamSql,
  readMigrationSource,
} from '../../../../test/helpers/migration-source.mjs';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDefaultCanonicalCatalogSeedSql,
  DEFAULT_CANONICAL_CATALOG_ENTRIES,
} from '../core/cloudflare.js';
import { createDefaultConfig } from '../core/config.js';

/**
 * The Admin migration stream seeds the platform's standard canonical field catalog into
 * `schema_catalogs` / `schema_catalog_versions`. This test ties that SQL seed to
 * DEFAULT_CANONICAL_CATALOG_ENTRIES, the definition the tenant's catalog is seeded from.
 */

const adminMigrationsDir = fileURLToPath(
  new URL('../../../../migrations/admin/d1', import.meta.url)
);
const HISTORICAL_MIGRATION = '041_platform_default_canonical_catalog.sql';
const sqlite3 = (() => {
  try {
    return execFileSync('which', ['sqlite3'], { encoding: 'utf-8' }).trim() || null;
  } catch {
    return null;
  }
})();

interface StoredEntry {
  id: string;
  stable_field_id: string;
  namespace: string;
  path: string;
  target_taxonomy: string;
  value_type: string;
  cardinality: string;
  classification: string;
  aliases_json: string;
  validation_json: string;
  ui_group_key: string;
  ui_group_label: string;
  ui_group_order: number;
  ui_field_order: number;
  examples_json: string;
  note: string | null;
  created_at: number;
  updated_at: number;
}

function expectedEntryRows() {
  return DEFAULT_CANONICAL_CATALOG_ENTRIES.map((entry) => ({
    id: `platform_${entry.stableFieldId.replace(/^field\.canonical\./, 'canonical_').replace(/[^a-zA-Z0-9_]/g, '_')}`,
    stable_field_id: entry.stableFieldId,
    namespace: 'authrim.canonical',
    path: entry.path,
    target_taxonomy: 'canonical',
    value_type: entry.valueType,
    cardinality: entry.cardinality,
    classification: entry.classification,
    aliases_json: '[]',
    validation_json: '{}',
    ui_group_key: entry.groupKey,
    ui_group_label: entry.groupLabel,
    ui_group_order: entry.groupOrder,
    ui_field_order: entry.fieldOrder,
    examples_json: JSON.stringify(entry.examples),
    note: null,
  }));
}

describe.skipIf(!sqlite3)('admin stream: the platform canonical field catalog', () => {
  let templateDir: string;
  let templatePath: string;
  let tempDir: string;
  let dbPath: string;
  const run = (sql: string) =>
    execFileSync(sqlite3!, [dbPath], { input: sql, encoding: 'utf-8', stdio: 'pipe' });
  const read = <T = Record<string, unknown>>(sql: string): T[] =>
    JSON.parse(
      execFileSync(sqlite3!, ['-json', dbPath, sql], { encoding: 'utf-8' }).trim() || '[]'
    );
  const platformEntries = () => {
    const rows = read<{ entries_json: string }>(
      "SELECT entries_json FROM schema_catalog_versions WHERE tenant_id = 'platform' AND version_kind = 'catalog_version'"
    );
    const parsed = (JSON.parse(rows[0]?.entries_json ?? '[]') as StoredEntry[]).map(
      ({ created_at: _c, updated_at: _u, ...rest }) => rest
    );
    return parsed.sort((a, b) => a.stable_field_id.localeCompare(b.stable_field_id));
  };

  beforeAll(() => {
    templateDir = mkdtempSync(join(tmpdir(), 'authrim-platform-catalog-migration-template-'));
    dbPath = templatePath = join(templateDir, 'admin.db');
    for (const sql of readCurrentStreamSql(adminMigrationsDir)) {
      run(sql);
    }
  });

  afterAll(() => rmSync(templateDir, { recursive: true, force: true }));

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'authrim-platform-catalog-migration-'));
    dbPath = join(tempDir, 'admin.db');
    copyFileSync(templatePath, dbPath);
  });

  afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

  it('preserves catalog seed ordering in the published bridge', () => {
    const release = JSON.parse(
      readMigrationSource(
        new URL('../../../../migrations/releases/', import.meta.url),
        '0.5.0.json'
      )
    ) as {
      upgradePaths: Array<{
        streams: Array<{
          id: string;
          files: Array<{ path: string; supersedes: Array<{ path: string }> }>;
        }>;
      }>;
    };
    const bundle = release.upgradePaths[0].streams.find((stream) => stream.id === 'admin-d1')!
      .files[0];
    const sources = bundle.supersedes.map((source) => source.path);
    const previous = '040_settings_legacy_import_state.sql';
    expect(sources).toContain(HISTORICAL_MIGRATION);
    expect(sources.indexOf(HISTORICAL_MIGRATION)).toBe(sources.indexOf(previous) + 1);
    const sql = readFileSync(join(adminMigrationsDir, bundle.path), 'utf8');
    const before = sql.indexOf('-- Consolidated from ' + previous + '\n');
    const after = sql.indexOf('-- Consolidated from ' + HISTORICAL_MIGRATION + '\n');
    expect(before).toBeGreaterThanOrEqual(0);
    expect(after).toBeGreaterThan(before);
  });

  it('makes exactly the rows that the field definition gives', () => {
    const expected = [...expectedEntryRows()].sort((a, b) =>
      a.stable_field_id.localeCompare(b.stable_field_id)
    );

    expect(expected.length).toBeGreaterThan(20);
    expect(platformEntries()).toEqual(expected);
    expect(
      read(
        "SELECT id, tenant_id, catalog_kind, catalog_key, display_name, lifecycle_state FROM schema_catalogs WHERE tenant_id = 'platform' AND catalog_kind = 'field_catalog'"
      )
    ).toEqual([
      {
        id: 'platform_default_canonical_catalog',
        tenant_id: 'platform',
        catalog_kind: 'field_catalog',
        catalog_key: 'authrim.platform_default_canonical',
        display_name: 'Authrim Platform Default Canonical Catalog',
        lifecycle_state: 'active',
      },
    ]);
    expect(
      read(
        "SELECT id, tenant_id, version_kind, catalog_id, lifecycle_state, compatibility_range FROM schema_catalog_versions WHERE tenant_id = 'platform' AND version_kind = 'catalog_version'"
      )
    ).toEqual([
      {
        id: 'platform_default_canonical_catalog_v1',
        tenant_id: 'platform',
        version_kind: 'catalog_version',
        catalog_id: 'platform_default_canonical_catalog',
        lifecycle_state: 'active',
        compatibility_range: '*',
      },
    ]);
  });

  it('classifies every field as the tenant’s seeded catalog does', () => {
    run(buildDefaultCanonicalCatalogSeedSql(createDefaultConfig('dev')));

    const classify = (tenantId: string) => {
      const rows = read<{ entries_json: string }>(
        `SELECT entries_json FROM schema_catalog_versions WHERE tenant_id = '${tenantId}' AND version_kind = 'catalog_version'`
      );
      return (JSON.parse(rows[0]?.entries_json ?? '[]') as StoredEntry[])
        .map((e) => ({
          stable_field_id: e.stable_field_id,
          namespace: e.namespace,
          path: e.path,
          value_type: e.value_type,
          cardinality: e.cardinality,
          classification: e.classification,
          ui_group_key: e.ui_group_key,
          ui_group_order: e.ui_group_order,
          ui_field_order: e.ui_field_order,
        }))
        .sort((a, b) => a.stable_field_id.localeCompare(b.stable_field_id));
    };

    expect(classify('platform')).toEqual(classify('default'));
    expect(
      read("SELECT COUNT(*) AS n FROM schema_catalogs WHERE catalog_kind = 'field_catalog'")
    ).toEqual([{ n: 2 }]);
  });

  it('does not depend on a tenant row, and does not touch the tenant’s catalog', () => {
    expect(
      read(
        "SELECT COUNT(*) AS n FROM schema_catalogs WHERE catalog_kind = 'field_catalog' AND tenant_id <> 'platform'"
      )
    ).toEqual([{ n: 0 }]);
    run(buildDefaultCanonicalCatalogSeedSql(createDefaultConfig('dev')));
    const tenantBefore = read(
      "SELECT entries_json FROM schema_catalog_versions WHERE tenant_id = 'default' AND version_kind = 'catalog_version'"
    );
    expect(tenantBefore).toHaveLength(1);
  });

  it('stamps its rows with a real time, not a placeholder', () => {
    const rows = read<{ created_at: number; updated_at: number }>(
      "SELECT created_at, updated_at FROM schema_catalog_versions WHERE tenant_id = 'platform' AND version_kind = 'catalog_version'"
    );

    expect(
      rows.every((row) => row.created_at > 1_700_000_000_000 && row.updated_at === row.created_at)
    ).toBe(true);
  });
});
