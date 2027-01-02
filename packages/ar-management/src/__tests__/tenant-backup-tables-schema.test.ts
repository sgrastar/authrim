import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TENANT_BACKUP_CORE_TABLES, TENANT_BACKUP_PII_TABLES } from '../admin-job-executor';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '../../../../migrations');

/** The tables left by a family's migrations, in order, with the text of their definition. */
function currentTables(family: string, engine: 'd1' | 'postgresql'): Map<string, string> {
  const dir = join(MIGRATIONS, family, engine);
  const tables = new Map<string, string>();
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const name of files) {
    const sql = readFileSync(join(dir, name), 'utf8');
    for (const dropped of sql.matchAll(
      /^DROP TABLE (?:IF EXISTS )?(?:public\.)?"?([a-z_]+)"?(?: CASCADE)?;/gm
    )) {
      tables.delete(dropped[1]);
    }
    for (const created of sql.matchAll(
      /^CREATE TABLE (?:IF NOT EXISTS )?(?:public\.)?"?([a-z_]+)"? \(\n([\s\S]*?)\n\);/gm
    )) {
      tables.set(created[1], created[2]);
    }
  }
  return tables;
}

describe('the tables a tenant backup exports', () => {
  it.each([
    ['core', TENANT_BACKUP_CORE_TABLES],
    ['pii', TENANT_BACKUP_PII_TABLES],
  ] as const)('exist in the current %s schema with a tenant_id column', (family, names) => {
    for (const engine of ['d1', 'postgresql'] as const) {
      const tables = currentTables(family, engine);
      expect(tables.size).toBeGreaterThan(5);
      for (const name of names) {
        expect(tables.has(name), `${family}/${engine}: ${name}`).toBe(true);
        expect(tables.get(name), `${family}/${engine}: ${name}.tenant_id`).toMatch(
          /^\s*tenant_id\s/m
        );
      }
    }
  });

  it('does not name contact_verifications, which the schema no longer has', () => {
    expect(TENANT_BACKUP_CORE_TABLES as readonly string[]).not.toContain('contact_verifications');
    expect(currentTables('core', 'd1').has('contact_verifications')).toBe(false);
  });
});
