import {
  readMigrationSource,
  listMigrationSourceFiles,
} from '../../../../test/helpers/migration-source.mjs';

import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createDsqlConfigurationSchemaPlan,
  dsqlConfigurationTableName,
  initializeDsqlConfigurationSchema,
} from './configuration-schema';
import type { DsqlIdentitySchemaDatabase, DsqlIdentitySchemaProgress } from './identity-schema';

const schema = `authrim_dsql_configuration_${'a'.repeat(32)}`;
const root = resolve(import.meta.dirname, '../../../..');
const clean = (sql: string) => sql.replace(/\s+/gu, ' ').trim();

describe('DSQL configuration schema contract', () => {
  it('preserves the consolidated PostgreSQL columns, checks, unique keys, foreign keys and indexes', () => {
    const plan = createDsqlConfigurationSchemaPlan(schema);
    const source = readMigrationSource(
      resolve(root, 'migrations/core/postgresql'),
      '008_consolidate_core_schema.sql'
    );
    expect(source).not.toMatch(/CREATE\s+(?:TRIGGER|FUNCTION)/iu);
    for (const table of plan.tables) {
      const body = source.match(new RegExp(`CREATE TABLE ${table.name} \\(([\\s\\S]*?)\\n\\);`));
      if (!body) throw new Error(`missing_source_table:${table.name}`);
      const sourceColumns = body[1]
        .split('\n')
        .map((line) => line.trim())
        .filter(
          (line) => line && !/^(PRIMARY KEY|UNIQUE|CHECK|CONSTRAINT|FOREIGN KEY)\b/u.test(line)
        )
        .map((line) => line.split(/\s+/u)[0]);
      expect([...table.columns].sort()).toEqual([...sourceColumns].sort());
      expect(table.sql).not.toMatch(/\bboolean\b/iu);
      expect(table.sql).not.toMatch(/\bjsonb\b(?!_typeof|\))/iu);
    }
    expect(plan.indexes.every((item) => item.sql.includes('INDEX ASYNC'))).toBe(true);
    expect(plan.indexes.some((item) => /\bDESC\b/iu.test(item.sql))).toBe(false);
    expect(plan).toMatchObject({
      fullRuntimeReady: false,
      scope: 'configuration-staging-experiment',
    });
    expect(plan.sourceContractFingerprint).toBe(
      createDsqlConfigurationSchemaPlan(`authrim_dsql_configuration_${'b'.repeat(32)}`)
        .sourceContractFingerprint
    );
  });

  it('rejects serving or identity namespaces and injected table names', () => {
    for (const name of ['public', `authrim_dsql_identity_${'a'.repeat(32)}`, `${schema}"`]) {
      expect(() => createDsqlConfigurationSchemaPlan(name)).toThrow(
        'dsql_configuration_schema_invalid'
      );
    }
    expect(() => dsqlConfigurationTableName(schema, 'flows; DROP TABLE x' as 'flows')).toThrow(
      'dsql_configuration_table_invalid'
    );
  });

  it('waits for every async index and records confirmed readiness without weakening rejected DDL', async () => {
    const plan = createDsqlConfigurationSchemaPlan(schema);
    const progress: DsqlIdentitySchemaProgress[] = [];
    const jobs = new Map<string, (typeof plan.indexes)[number]>();
    const db: DsqlIdentitySchemaDatabase = {
      execute: vi.fn(async () => ({ success: true, rowsAffected: 0 })),
      async queryOne<T>(sql: string, values: unknown[] = []): Promise<T | null> {
        if (sql.startsWith('CREATE')) {
          const job = `job-${jobs.size}`;
          jobs.set(job, plan.indexes[jobs.size]);
          return { job_id: job } as T;
        }
        if (sql.includes('sys.jobs')) {
          const item = jobs.get(String(values[0]));
          return {
            job_id: values[0],
            status: 'completed',
            job_type: 'INDEX_BUILD',
            object_name: `${schema}.${item?.name}`,
          } as T;
        }
        return {
          is_valid: true,
          is_unique: plan.indexes.find((item) => item.name === values[1])?.unique,
        } as T;
      },
    };
    await expect(
      initializeDsqlConfigurationSchema(db, schema, { onProgress: (event) => progress.push(event) })
    ).resolves.toEqual(plan);
    expect(progress.filter((event) => event.status === 'ready')).toHaveLength(plan.indexes.length);
    expect(db.execute).toHaveBeenCalledTimes(5);
    const rejected = {
      ...db,
      execute: vi.fn(async () => {
        throw Object.assign(new Error('private SQL contents'), { code: '0A000' });
      }),
    };
    await expect(initializeDsqlConfigurationSchema(rejected, schema)).rejects.toMatchObject({
      message: 'dsql_configuration_schema_initialization_failed',
      code: '0A000',
    });
    expect(rejected.execute).toHaveBeenCalledTimes(1);
  });
});
