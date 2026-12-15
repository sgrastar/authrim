import { PostgresAdapter } from '@authrim/ar-lib-core';
import { logProducerFixture } from '../../../../test/helpers/log-iceberg-producer-fixture.mjs';
import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beginGroupInputBoundary,
  settleGroupInputBoundary,
  type DatabaseAdapter,
  type TransactionContext,
} from '@authrim/ar-lib-core/db/adapter';
import { withGroupInputWrite } from '@authrim/ar-lib-core/services/dynamic-groups/write-boundary';
import { SavedGroupInputReader } from '@authrim/ar-lib-core/services/dynamic-groups/inputs';
import { AuroraDsqlAdapter } from './adapter';
import {
  createDsqlGroupBoundarySchemaPlan,
  createDsqlGroupInputMutations,
} from './group-input-mutations';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
(databaseUrl ? describe : describe.skip).each(['native-postgres', 'dsql-explicit'] as const)(
  'group input boundaries (%s)',
  (mode) => {
    let schema: string;
    let pool: Pool;
    let db: AuroraDsqlAdapter;
    let adapter: DatabaseAdapter;
    let native: PostgresAdapter | undefined;
    let logs: Awaited<ReturnType<typeof logProducerFixture>>;
    const input = {
      id: 'boundary-a',
      tenantId: 'tenant-a',
      userId: 'user-a',
      operation: 'profile',
      createdAt: 2000,
    };
    beforeEach(async () => {
      logs = await logProducerFixture('scheduled', { separateAdmin: true });
      schema = `authrim_groups_${randomUUID().replaceAll('-', '')}`;
      pool = new Pool({
        connectionString: databaseUrl,
        max: 4,
        options: `-c search_path=${schema},public`,
      });
      db = new AuroraDsqlAdapter(
        {
          hostname: `${'a'.repeat(26)}.dsql.ap-northeast-1.on.aws`,
          region: 'ap-northeast-1',
          user: 'admin',
        },
        {
          poolFactory: () => pool,
          sleep: async () => {},
          random: () => 0,
          ...(mode === 'dsql-explicit' ? { groupInputSchema: schema } : {}),
        }
      );
      await pool.query(`CREATE SCHEMA "${schema}"`);
      for (const table of createDsqlGroupBoundarySchemaPlan(schema).tables)
        await pool.query(table.sql);
      await pool.query(`CREATE TABLE core_audit_events(id TEXT PRIMARY KEY,tenant_id TEXT,event_category TEXT,
      event_type TEXT,actor_id TEXT,subject_id TEXT,payload_json TEXT,event_at BIGINT,created_at BIGINT);
      CREATE TABLE core_coordination_state(scope_id TEXT NOT NULL,namespace TEXT NOT NULL,state_key TEXT NOT NULL,
      epoch_or_version BIGINT,created_at BIGINT,updated_at BIGINT,PRIMARY KEY(scope_id,namespace,state_key));
      CREATE TABLE account_pii_records(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,version BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY(tenant_id,user_id));
      CREATE TABLE synthetic_profile(id TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE identity_accounts(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
      lifecycle_state TEXT NOT NULL,updated_at BIGINT,PRIMARY KEY(tenant_id,user_id));
      INSERT INTO identity_accounts VALUES ('tenant-a','user-a','active',1)`);
      // The boundary takes the live-subject lock (K3) on the subject's account row.
      adapter = db;
      if (mode === 'native-postgres') {
        native = new PostgresAdapter({
          connectionString: databaseUrl,
          clientFactory: async () => {
            const owned = await pool.connect();
            return {
              async query<T>(sql: string, params?: unknown[]) {
                const result = await owned.query(sql, params);
                return {
                  rows: result.rows as T[],
                  rowCount: result.rowCount ?? result.rows.length,
                };
              },
              async end() {
                owned.release();
              },
            };
          },
        });
        adapter = native;
      }
    });
    afterEach(async () => {
      logs?.close();
      await native?.close();
      native = undefined;
      if (schema && pool) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db?.close();
    });
    const revision = async () =>
      Number(
        (
          await pool.query<{ revision: string }>(
            "SELECT input_revision AS revision FROM dynamic_group_evaluations WHERE tenant_id = 'tenant-a' AND eval_kind = 'user_evaluation' AND eval_key = 'user-a'"
          )
        ).rows[0]?.revision ?? 0
      );
    const openBoundaries = async () =>
      (
        await pool.query<{ id: string; status: string }>(
          "SELECT cursor_id AS id, status FROM dynamic_group_evaluations WHERE eval_kind = 'user_evaluation' AND eval_key LIKE 'boundary:%'"
        )
      ).rows;
    const reader = () =>
      new SavedGroupInputReader(
        adapter,
        adapter,
        adapter,
        'tenant-a',
        'user-a',
        undefined,
        logs.env
      );

    it('runs the existing write boundary and fences readers until both effects commit', async () => {
      const value = await withGroupInputWrite(
        adapter,
        'tenant-a',
        'user-a',
        'profile',
        async () => {
          expect(await revision()).toBe(1);
          await expect(reader().version()).rejects.toThrow('group_input_write_unsettled');
          await pool.query("INSERT INTO synthetic_profile VALUES ('user-a','changed')");
          return 'result';
        }
      );
      expect(value).toBe('result');
      expect(await revision()).toBe(2);
      expect(await openBoundaries()).toEqual([]);
      expect(await reader().version()).toMatchObject({ core: 2, pii: 0, metadata: 2 });
    });

    it('keeps partial cross-database writes fenced until explicit audited recovery', async () => {
      await expect(
        withGroupInputWrite(adapter, 'tenant-a', 'user-a', 'profile', async () => {
          await pool.query("INSERT INTO synthetic_profile VALUES ('user-a','partial')");
          throw new Error('synthetic cross-database failure');
        })
      ).rejects.toThrow('synthetic cross-database failure');
      const boundaries = await openBoundaries();
      expect(boundaries).toHaveLength(1);
      expect(boundaries[0].status).toBe('failed');
      expect(await revision()).toBe(1);
      await expect(reader().version()).rejects.toThrow('group_input_write_unsettled');
      await reader().acceptFailedWrites([boundaries[0].id], 'operator-a');
      expect(await revision()).toBe(2);
      const audit = await logs.rows('core.core_audit_events');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        tenant_id: 'tenant-a',
        event_category: 'dynamic_group',
        event_type: 'input_recovery',
        actor_id: 'operator-a',
        subject_id: 'user-a',
      });
      expect(JSON.parse(String(audit[0].payload_json))).toEqual({
        user_id: 'user-a',
        rule_version: 0,
        generation: 0,
        actorId: 'operator-a',
        acceptedBoundaryIds: [boundaries[0].id],
      });
      expect(await logs.rows('core.core_audit_events', 'tenant-b')).toEqual([]);
      expect((await pool.query('SELECT * FROM core_audit_events')).rows).toEqual([]);
      expect(await openBoundaries()).toEqual([]);
      expect(await reader().version()).toMatchObject({ core: 2 });
    });

    it('never accepts an in-flight boundary or another tenant boundary', async () => {
      await beginGroupInputBoundary(adapter, input);
      await expect(reader().acceptFailedWrites([input.id], 'operator-a')).rejects.toThrow(
        'group_recovery_conflict'
      );
      await settleGroupInputBoundary(adapter, { ...input, tenantId: 'tenant-b' }, 'completed');
      expect(await revision()).toBe(1);
      expect(await openBoundaries()).toHaveLength(1);
    });

    it('rolls back the boundary if its revision cannot advance', async () => {
      await pool.query(
        'ALTER TABLE dynamic_group_evaluations ADD CONSTRAINT synthetic_failure CHECK(input_revision<1)'
      );
      await expect(beginGroupInputBoundary(adapter, input)).rejects.toMatchObject({
        code: '23514',
      });
      expect(await openBoundaries()).toEqual([]);
    });

    it('does not double invalidate when completion is retried', async () => {
      await beginGroupInputBoundary(adapter, input);
      await settleGroupInputBoundary(adapter, input, 'completed');
      await settleGroupInputBoundary(adapter, input, 'completed');
      expect(await revision()).toBe(2);
    });

    if (mode === 'dsql-explicit')
      it('reconciles lost begin acknowledgement from the exact scoped boundary', async () => {
        const capability = createDsqlGroupInputMutations(
          {
            query: db.query.bind(db),
            queryOne: db.queryOne.bind(db),
            execute: db.execute.bind(db),
            async retryableTransaction<T>(fn: (tx: TransactionContext) => Promise<T>) {
              await db.retryableTransaction(fn);
              throw new Error('lost');
            },
          },
          schema
        );
        await capability.begin(input);
        expect(await revision()).toBe(1);
        await expect(capability.begin({ ...input, tenantId: 'tenant-b' })).rejects.toThrow(
          'group_boundary_operation_conflict'
        );
        expect(await revision()).toBe(1);
      });
  }
);
