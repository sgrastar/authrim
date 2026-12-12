import {
  listMigrationsAfterFreshBaseline,
  readMigrationSource,
} from '../../../../test/helpers/migration-source.mjs';

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { POSTGRES_RESTORE_TABLE_CONTRACTS } from '../import/postgres-restore-table-contract';
import {
  createDsqlIdentitySchemaPlan,
  dsqlIdentityTableName,
  initializeDsqlIdentitySchema,
  type DsqlIdentitySchemaDatabase,
  type DsqlIdentitySchemaProgress,
} from './identity-schema';

const SCHEMA = `authrim_dsql_identity_${'a'.repeat(32)}`;
const ROOT = resolve(import.meta.dirname, '../../../..');
const clean = (text: string) => text.replace(/\s+/gu, ' ').trim();

// Explicitly reevaluated source changes, not a declaration of DSQL Guest support. The
// disposable three-table baseline still lacks the Guest workflow, epochs, markers and guards.
// Pin the complete migrations so changed function bodies require another review too.
const REVIEWED_GUEST_SOURCE: Readonly<
  Record<string, { sha256: string; triggers: Readonly<Record<string, readonly string[]>> }>
> = {
  'core/017_guest_erasure_admission.sql': {
    sha256: '89a42a7289995dc3f4913971150e71dd8395c3e37334cebf0c660e05e3de6f2e',
    triggers: {
      passkeys: [
        'CREATE TRIGGER trg_guest_core_passkeys BEFORE INSERT OR UPDATE OR DELETE ON passkeys FOR EACH ROW EXECUTE FUNCTION authrim_guest_core_source_guard();',
      ],
    },
  },
};
function assertReviewedSourceTriggers(
  family: string,
  filename: string,
  migration: string,
  table: string
): void {
  const declarations = Array.from(
    migration.matchAll(
      new RegExp(`CREATE TRIGGER[^;]+ ON (?:public\\.)?"?${table}"?(?=\\s|$)[^;]*;`, 'gu')
    ),
    (match) => clean(match[0])
  );
  const reviewed = REVIEWED_GUEST_SOURCE[`${family}/${filename}`];
  if (reviewed) expect(createHash('sha256').update(migration).digest('hex')).toBe(reviewed.sha256);
  expect(declarations).toEqual(reviewed?.triggers[table] ?? []);
}

function database() {
  const plan = createDsqlIdentitySchemaPlan(SCHEMA);
  const state = {
    status: 'completed',
    statuses: [] as string[],
    jobOverrides: {} as Record<string, unknown>,
    catalogValid: true,
    missingJob: false,
    missingJobId: false,
  };
  let nextIndex = 0;
  const jobs = new Map<string, (typeof plan.indexes)[number]>();
  const db = {
    execute: vi
      .fn<DsqlIdentitySchemaDatabase['execute']>()
      .mockResolvedValue({ success: true, rowsAffected: 0 }),
    queryOne: vi
      .fn<DsqlIdentitySchemaDatabase['queryOne']>()
      .mockImplementation(async <T>(sql: string, params?: unknown[]): Promise<T | null> => {
        if (sql.startsWith('CREATE ')) {
          if (state.missingJobId) return null;
          const jobId = `synthetic-job-${nextIndex}`;
          jobs.set(jobId, plan.indexes[nextIndex++]);
          return { job_id: jobId } as T;
        }
        if (sql.includes('FROM sys.jobs')) {
          if (state.missingJob) return null;
          const index = jobs.get(String(params?.[0]));
          return {
            job_id: params?.[0],
            status: state.statuses.shift() ?? state.status,
            job_type: 'INDEX_BUILD',
            object_name: `${SCHEMA}.${index?.name}`,
            ...state.jobOverrides,
          } as T;
        }
        const index = plan.indexes.find((item) => item.name === params?.[1]);
        return { is_valid: state.catalogValid, is_unique: index?.unique } as T;
      }) as DsqlIdentitySchemaDatabase['queryOne'] & {
      mock: { calls: Parameters<DsqlIdentitySchemaDatabase['queryOne']>[] };
    },
  } satisfies DsqlIdentitySchemaDatabase;
  return { db, state, plan };
}

describe('DSQL native identity evaluation schema', () => {
  it('preserves PostgreSQL column types, defaults, checks, keys and every index for the slice', () => {
    const plan = createDsqlIdentitySchemaPlan(SCHEMA);
    for (const table of plan.tables) {
      const family = table.name === 'account_pii_records' ? 'pii' : 'core';
      if (family === 'pii') {
        const piiConsolidated = readMigrationSource(
          resolve(ROOT, 'migrations/pii/postgresql/'),
          '004_consolidate_pii_trigger_free.sql'
        );
        const body = piiConsolidated.match(
          new RegExp(`CREATE TABLE public\\.${table.name} \\(([\\s\\S]*?)\\n\\);`)
        );
        expect(body).not.toBeNull();
        if (!body) throw new Error('source_table_missing');
        const normParens = (text: string) =>
          clean(text).replace(/\(\s+/gu, '(').replace(/\s+\)/gu, ')');
        expect(normParens(table.sql)).toBe(
          normParens(`CREATE TABLE "${SCHEMA}"."${table.name}" (${body[1]})`)
        );
        const contract = POSTGRES_RESTORE_TABLE_CONTRACTS.find((item) => item.table === table.name);
        if (!contract) throw new Error('source_contract_missing');
        expect(table.datasetId).toBe(contract.datasetId);
        expect(table.columns).toEqual(contract.columns);
        expect(piiConsolidated).not.toMatch(/CREATE TRIGGER/iu);
        const sourceIndexes = Array.from(
          piiConsolidated.matchAll(
            new RegExp(
              `CREATE (UNIQUE )?INDEX ([a-z_]+)\\s+ON public\\.${table.name}\\(([^;]+);`,
              'gu'
            )
          )
        ).map((match) =>
          clean(
            `CREATE ${match[1] ?? ''}INDEX ASYNC "${match[2]}" ON "${SCHEMA}"."${table.name}" (${match[3]}`
          )
        );
        expect(
          plan.indexes
            .filter((index) => index.table === table.name)
            .map((index) => clean(index.sql))
            .sort()
        ).toEqual(sourceIndexes.sort());
        continue;
      }
      const coreConsolidated = readMigrationSource(
        resolve(ROOT, 'migrations/core/postgresql/'),
        '008_consolidate_core_schema.sql'
      );
      const body = coreConsolidated.match(
        new RegExp(`CREATE TABLE ${table.name} \\(([\\s\\S]*?)\\n\\);`)
      );
      expect(body).not.toBeNull();
      if (!body) throw new Error('source_table_missing');
      const sourceColumns = body[1]
        .split('\n')
        .map((line) => line.trim())
        .filter(
          (line) => line && !/^(PRIMARY KEY|UNIQUE|CHECK|CONSTRAINT|FOREIGN KEY)\b/u.test(line)
        )
        .map((line) => line.split(/\s+/u)[0]);
      const contract = POSTGRES_RESTORE_TABLE_CONTRACTS.find((item) => item.table === table.name);
      if (!contract) throw new Error('source_contract_missing');
      expect(table.datasetId).toBe(contract.datasetId);
      expect(table.columns).toEqual(contract.columns);
      expect([...table.columns].sort()).toEqual(sourceColumns.sort());
      expect(coreConsolidated).not.toMatch(/CREATE TRIGGER/iu);
      expect(
        plan.indexes
          .filter((index) => index.table === table.name)
          .every((index) => index.sql.includes('INDEX ASYNC') && !/\bDESC\b/iu.test(index.sql))
      ).toBe(true);
    }
    expect(plan.tables.map((table) => table.name)).toEqual([
      'identity_accounts',
      'account_pii_records',
      'passkeys',
    ]);
    expect(plan.indexes).toHaveLength(16);
    expect(plan.fullRuntimeReady).toBe(false);
    expect(plan.scope).toBe('identity-staging-experiment');
  });

  it('does not claim Guest erasure admission from the disposable baseline experiment', () => {
    const plan = createDsqlIdentitySchemaPlan(SCHEMA);
    expect(plan.scope).toBe('identity-staging-experiment');
    expect(plan.fullRuntimeReady).toBe(false);
    expect(plan.tables.map(({ name }) => name)).toEqual([
      'identity_accounts',
      'account_pii_records',
      'passkeys',
    ]);
    expect(
      plan.tables.some(({ sql }) =>
        /guest_(?:core|pii)_mutation_epoch|guest_pii_erasure_markers|CREATE TRIGGER/iu.test(sql)
      )
    ).toBe(false);
    const known = readMigrationSource(
      resolve(ROOT, 'migrations/core/postgresql/'),
      '017_guest_erasure_admission.sql'
    );
    expect(() =>
      assertReviewedSourceTriggers('core', 'unreviewed.sql', known, 'passkeys')
    ).toThrow();
    expect(() =>
      assertReviewedSourceTriggers(
        'core',
        '017_guest_erasure_admission.sql',
        known.replace('RAISE EXCEPTION', 'RAISE NOTICE'),
        'passkeys'
      )
    ).toThrow();
    const triggerFreePii = readMigrationSource(
      resolve(ROOT, 'migrations/pii/postgresql/'),
      '004_consolidate_pii_trigger_free.sql'
    );
    expect(triggerFreePii).not.toMatch(/CREATE TRIGGER/iu);
  });

  it('fingerprints the source contracts and native definitions independently of the trial namespace', () => {
    const first = createDsqlIdentitySchemaPlan(SCHEMA);
    const second = createDsqlIdentitySchemaPlan(`authrim_dsql_identity_${'b'.repeat(32)}`);
    expect(first.sourceContractFingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.sourceContractFingerprint).toBe(second.sourceContractFingerprint);
    expect(first.tables[0].sql).not.toBe(second.tables[0].sql);
  });

  it.each([
    'public',
    'authrim_dsql_identity_',
    `authrim_dsql_identity_${'A'.repeat(32)}`,
    `${SCHEMA}";DROP SCHEMA public`,
  ])(
    'rejects non-experimental or injectable namespace %s before database access',
    async (schema) => {
      const { db } = database();
      await expect(initializeDsqlIdentitySchema(db, schema)).rejects.toThrow(
        'dsql_identity_schema_invalid'
      );
      expect(db.execute).not.toHaveBeenCalled();
      expect(db.queryOne).not.toHaveBeenCalled();
    }
  );

  it('restricts table-name interpolation to the native allowlist', () => {
    expect(dsqlIdentityTableName(SCHEMA, 'identity_accounts')).toBe(
      `"${SCHEMA}"."identity_accounts"`
    );
    expect(() =>
      dsqlIdentityTableName(SCHEMA, 'identity_accounts"' as 'identity_accounts')
    ).toThrow('dsql_identity_table_invalid');
  });

  it('initializes separate DDL operations and waits for actual job completion and catalog validity', async () => {
    const { db, state, plan } = database();
    state.statuses = ['submitted', 'processing', 'completed'];
    const progress: DsqlIdentitySchemaProgress[] = [];
    const sleep = vi.fn().mockResolvedValue(undefined);
    const result = await initializeDsqlIdentitySchema(db, SCHEMA, {
      sleep,
      pollIntervalMs: 7,
      onProgress: (event) => progress.push(event),
    });
    expect(result).toEqual(plan);
    expect(sleep.mock.calls).toEqual([[7], [7]]);
    expect(db.execute.mock.calls.map(([sql]) => sql)).toEqual([
      `CREATE SCHEMA "${SCHEMA}"`,
      ...plan.tables.map((table) => table.sql),
    ]);
    expect(
      db.queryOne.mock.calls.filter(([sql]) => sql.startsWith('CREATE ')).map(([sql]) => sql)
    ).toEqual(plan.indexes.map((index) => index.sql));
    expect(progress.filter((event) => event.status === 'ready')).toHaveLength(16);
    expect(progress.slice(0, 4)).toEqual([
      { kind: 'schema', name: SCHEMA, status: 'attempted' },
      { kind: 'schema', name: SCHEMA, status: 'created' },
      { kind: 'table', name: 'identity_accounts', status: 'attempted' },
      { kind: 'table', name: 'identity_accounts', status: 'created' },
    ]);
    for (const [sql] of [...db.execute.mock.calls, ...db.queryOne.mock.calls]) {
      expect(sql).not.toMatch(/;|IF NOT EXISTS|DROP|CASCADE|BEGIN|COMMIT/iu);
    }
  });

  it('does not adopt an existing schema or clean up an ambiguous create', async () => {
    const { db } = database();
    const progress: DsqlIdentitySchemaProgress[] = [];
    db.execute.mockRejectedValueOnce(Object.assign(new Error('secret SQL'), { code: '42P06' }));
    await expect(
      initializeDsqlIdentitySchema(db, SCHEMA, { onProgress: (event) => progress.push(event) })
    ).rejects.toMatchObject({
      message: 'dsql_identity_schema_initialization_failed',
      code: '42P06',
    });
    expect(progress).toEqual([{ kind: 'schema', name: SCHEMA, status: 'attempted' }]);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(db.queryOne).not.toHaveBeenCalled();
  });

  it('halts on table initialization failure without touching subsequent tables or indexes', async () => {
    const { db } = database();
    const progress: DsqlIdentitySchemaProgress[] = [];
    db.execute
      .mockResolvedValueOnce({ success: true, rowsAffected: 0 })
      .mockResolvedValueOnce({ success: false, rowsAffected: 0 });
    await expect(
      initializeDsqlIdentitySchema(db, SCHEMA, { onProgress: (event) => progress.push(event) })
    ).rejects.toThrow('dsql_identity_table_create_failed');
    expect(progress.at(-1)).toEqual({
      kind: 'table',
      name: 'identity_accounts',
      status: 'attempted',
    });
    expect(db.execute).toHaveBeenCalledTimes(2);
    expect(db.queryOne).not.toHaveBeenCalled();
  });

  it.each([
    ['missing job ID', { missingJobId: true }, 'index_job_missing'],
    ['missing job status', { missingJob: true }, 'index_job_invalid'],
    ['wrong job type', { jobOverrides: { job_type: 'DROP' } }, 'index_job_invalid'],
    ['another schema', { jobOverrides: { object_name: 'public.elsewhere' } }, 'index_job_invalid'],
    ['failed job', { status: 'failed' }, 'index_build_failed'],
    ['unknown job state', { status: 'unexpected' }, 'index_status_invalid'],
    ['invalid catalog index', { catalogValid: false }, 'index_catalog_invalid'],
  ])(
    'rejects %s, never returns a ready schema or performs cleanup',
    async (_label, change, reason) => {
      const { db, state } = database();
      Object.assign(state, change);
      const progress: DsqlIdentitySchemaProgress[] = [];
      await expect(
        initializeDsqlIdentitySchema(db, SCHEMA, { onProgress: (event) => progress.push(event) })
      ).rejects.toThrow(`dsql_identity_${reason}`);
      expect(progress.some((event) => event.status === 'ready')).toBe(false);
      expect(db.queryOne.mock.calls.filter(([sql]) => sql.startsWith('CREATE '))).toHaveLength(1);
      expect(db.execute).toHaveBeenCalledTimes(4);
    }
  );

  it('bounds in-progress jobs and leaves caller-visible pending ownership for safe cleanup', async () => {
    const { db, state } = database();
    state.status = 'processing';
    const sleep = vi.fn().mockResolvedValue(undefined);
    const progress: DsqlIdentitySchemaProgress[] = [];
    await expect(
      initializeDsqlIdentitySchema(db, SCHEMA, {
        maxIndexPolls: 2,
        sleep,
        onProgress: (event) => progress.push(event),
      })
    ).rejects.toThrow('dsql_identity_index_wait_exhausted');
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(progress.at(-1)).toMatchObject({
      kind: 'index',
      status: 'created',
      jobId: 'synthetic-job-0',
    });
    expect(db.queryOne.mock.calls.filter(([sql]) => sql.includes('FROM sys.jobs'))).toHaveLength(2);
  });

  it('allows a default async index build to complete after more than sixty polls', async () => {
    const { db, state } = database();
    state.statuses = [...Array<string>(61).fill('processing'), 'completed'];
    const sleep = vi.fn().mockResolvedValue(undefined);
    const plan = await initializeDsqlIdentitySchema(db, SCHEMA, { sleep });
    expect(plan.fullRuntimeReady).toBe(false);
    expect(sleep).toHaveBeenCalledTimes(61);
    expect(sleep.mock.calls.every(([milliseconds]) => milliseconds === 500)).toBe(true);
    expect(db.queryOne.mock.calls.filter(([sql]) => sql.includes('FROM sys.jobs'))).toHaveLength(
      77
    );
  });

  it.each([
    { maxIndexPolls: 0 },
    { maxIndexPolls: 601 },
    { pollIntervalMs: -1 },
    { pollIntervalMs: 5001 },
  ])('validates poll bounds before creating objects: %j', async (options) => {
    const { db } = database();
    await expect(initializeDsqlIdentitySchema(db, SCHEMA, options)).rejects.toThrow(
      'dsql_identity_schema_poll_options_invalid'
    );
    expect(db.execute).not.toHaveBeenCalled();
  });
});
