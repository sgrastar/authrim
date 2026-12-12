import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { processConsentItemDecisions } from '../../utils/consent-statements';
import { projectStatementConsentGeneration } from '../statement-consent-generations';

describe('production writers with consolidated trigger-free database enforcement', () => {
  let metadata: ReturnType<typeof sqliteAdapter>;
  let account: ReturnType<typeof sqliteAdapter>;
  const target = { terms: { version_id: 'v1', version: '20261025' } };
  const projection = {
    statement_id: 'terms',
    definition_generation: 1,
    closed_generation: 0,
    mode: 'enforced' as const,
  };
  const write = (user = 'user-a', decision: 'granted' | 'denied' = 'granted') =>
    processConsentItemDecisions(
      { metadata: metadata.adapter, account: account.adapter },
      'tenant-a',
      user,
      { terms: decision },
      {},
      undefined,
      target
    );
  beforeEach(async () => {
    metadata = sqliteAdapter('core');
    account = sqliteAdapter('core');
    account.db.exec('PRAGMA foreign_keys=ON');
    await metadata.adapter.execute(
      "INSERT INTO consent_statements(id,tenant_id,slug,is_active,created_at,updated_at) VALUES('terms','tenant-a','terms',1,1,1)"
    );
    await metadata.adapter.execute(
      "INSERT INTO consent_statement_versions(id,tenant_id,statement_id,version,effective_at,status,is_current,content_hash,created_at,updated_at) VALUES('v1','tenant-a','terms','20261025',1,'active',1,?,1,1)",
      ['b'.repeat(64)]
    );
  });
  afterEach(() => {
    metadata.db.close();
    account.db.close();
  });

  it('admits repeated consent, another user, and withdrawal without replacing authority', async () => {
    await write();
    await write();
    await write('user-b');
    await write('user-a', 'denied');
    expect(
      await account.adapter.query(
        "SELECT user_id,status FROM user_consent_records WHERE tenant_id='tenant-a' ORDER BY user_id"
      )
    ).toEqual([
      { user_id: 'user-a', status: 'withdrawn' },
      { user_id: 'user-b', status: 'granted' },
    ]);
    expect(
      await account.adapter.queryOne(
        "SELECT COUNT(*) AS n FROM core_audit_events WHERE tenant_id='tenant-a' AND event_category='consent_item'"
      )
    ).toEqual({ n: 3 });
  });

  it('updates and retries generation projection, including retirement closure', async () => {
    await write();
    await projectStatementConsentGeneration(account.adapter, 'tenant-a', projection);
    await projectStatementConsentGeneration(account.adapter, 'tenant-a', projection);
    await projectStatementConsentGeneration(account.adapter, 'tenant-a', {
      ...projection,
      definition_generation: 2,
      closed_generation: 1,
      mode: 'closed',
    });
    await expect(
      projectStatementConsentGeneration(account.adapter, 'tenant-a', projection)
    ).rejects.toThrow('statement_consent_projection_stale');
    expect(
      await account.adapter.queryOne(
        `SELECT status AS mode,
                epoch_or_version AS definition_generation,
                fencing_token AS closed_generation
           FROM core_coordination_state
          WHERE scope_id = 'tenant-a'
            AND namespace = 'schema_metadata'
            AND state_key = 'statement_consent:terms'`
      )
    ).toEqual({ mode: 'closed', definition_generation: 2, closed_generation: 1 });
  });

  it('rejects foreign identity mutation on guards and records', async () => {
    await write();
    await account.adapter.execute(
      `UPDATE core_coordination_state
          SET correlation_id = '["other-acc","other-phys","other-epoch"]',
              value_json = '{"account_id":"other-acc","physical_id":"other-phys","restore_epoch":"other-epoch"}'
        WHERE scope_id = 'tenant-a'
          AND namespace = 'schema_metadata'
          AND state_key = 'statement_consent:terms'`
    );
    await expect(
      projectStatementConsentGeneration(account.adapter, 'tenant-a', projection)
    ).rejects.toThrow('statement_consent_restore_rebind_required');
    await expect(write('user-a', 'denied')).rejects.toThrow(
      'statement_consent_restore_rebind_required'
    );
  });

  it('bootstraps two users concurrently without replacing their shared statement guard', async () => {
    await Promise.all([write('user-a'), write('user-b')]);
    expect(
      await account.adapter.queryOne(
        "SELECT COUNT(*) AS n FROM user_consent_records WHERE tenant_id='tenant-a'"
      )
    ).toEqual({ n: 2 });
    expect(
      await account.adapter.queryOne(
        "SELECT COUNT(*) AS n FROM core_coordination_state WHERE scope_id='tenant-a' AND namespace='schema_metadata'"
      )
    ).toEqual({ n: 2 });
  });

  it('recovers a competing creator after its primary-key failure only from the committed row', async () => {
    const execute = account.adapter.execute.bind(account.adapter);
    let raced = false;
    account.adapter.execute = async (sql, params) => {
      if (
        !raced &&
        sql.includes('INSERT INTO core_coordination_state') &&
        params?.[1] === 'statement_consent:terms'
      ) {
        raced = true;
        await execute(sql, params);
        throw Object.assign(new Error('concurrent_primary_key_violation'), { code: '23505' });
      }
      return execute(sql, params);
    };
    await write();
    expect(raced).toBe(true);
    expect(
      await account.adapter.queryOne(
        "SELECT revision FROM user_consent_records WHERE tenant_id='tenant-a'"
      )
    ).toEqual({ revision: 1 });
  });

  it.each(['tenant', 'statement'])(
    'rereads a %s bootstrap after an ambiguous insert result',
    async (kind) => {
      const execute = account.adapter.execute.bind(account.adapter);
      let injected = false;
      const expectedKey =
        kind === 'tenant' ? 'statement_consent_tenant' : 'statement_consent:terms';
      account.adapter.execute = async (sql, params) => {
        const result = await execute(sql, params);
        if (
          !injected &&
          sql.includes('INSERT INTO core_coordination_state') &&
          params?.[1] === expectedKey
        ) {
          injected = true;
          throw new Error('injected_bootstrap_result_unknown');
        }
        return result;
      };
      await write();
      await write();
      expect(injected).toBe(true);
      expect(
        await account.adapter.queryOne(
          "SELECT COUNT(*) AS n FROM core_audit_events WHERE tenant_id='tenant-a' AND event_category='consent_item'"
        )
      ).toEqual({ n: 1 });
    }
  );
});
