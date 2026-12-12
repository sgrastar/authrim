import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { DatabaseAdapter } from '../../db/adapter';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { processConsentItemDecisions, activateVersion } from '../../utils/consent-statements';
import { withdrawStatementConsent } from '../statement-consent-writes';
import { projectStatementConsentGeneration } from '../statement-consent-generations';
import { listUserStatementConsentRecords } from '../statement-consent-records';
import type { StatementConsentStores } from '../statement-consent-stores';

/**
 * Writes of statement consent when the definitions (metadata database) and the subject's records
 * (account database) are different databases on the consolidated v0.6.0 core schema.
 */

const TENANT = 'tenant-a';
const USER = 'user-a';
const STATEMENT = 'statement-terms';
const VERSION_ID = 'version-terms-1';
const HASH = 'b'.repeat(64);
const evidence = { client_id: 'client-a', user_agent: 'ua' };
const target = { [STATEMENT]: { version_id: VERSION_ID, version: '20261025' } };

interface Fixture {
  db: DatabaseSync;
  adapter: DatabaseAdapter;
}

function core(): Fixture {
  const fixture = sqliteAdapter('core');
  // These tests read the whole tables: leave out the baseline tenant's default statements.
  fixture.db.exec(`DELETE FROM core_coordination_state WHERE namespace = 'schema_metadata';
    DELETE FROM consent_statement_versions;
    DELETE FROM consent_statements;`);
  return fixture;
}

async function seedDefinitions(adapter: DatabaseAdapter, withdrawalAllowed = 1): Promise<void> {
  await adapter.execute(
    `INSERT INTO consent_statements(id,tenant_id,slug,is_active,withdrawal_allowed,record_retention_days,reconsent_interval_days,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    [STATEMENT, TENANT, 'terms', 1, withdrawalAllowed, 30, 90, 1, 1]
  );
  await adapter.execute(
    `INSERT INTO consent_statement_versions(id,tenant_id,statement_id,version,effective_at,status,is_current,content_hash,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    [VERSION_ID, TENANT, STATEMENT, '20261025', 1, 'active', 1, HASH, 1, 1]
  );
}

describe('statement consent writes across metadata and account databases', () => {
  let metadata: Fixture;
  let account: Fixture;
  let stores: StatementConsentStores;

  beforeEach(async () => {
    metadata = core();
    account = core();
    account.db.exec('PRAGMA foreign_keys=ON');
    stores = { metadata: metadata.adapter, account: account.adapter };
    await seedDefinitions(metadata.adapter);
  });

  afterEach(() => {
    metadata.db.close();
    account.db.close();
  });

  const count = async (adapter: DatabaseAdapter, sqlFrag: string) =>
    (await adapter.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sqlFrag}`))[0].n;

  it('writes the record and its history to the account database only', async () => {
    await processConsentItemDecisions(
      stores,
      TENANT,
      USER,
      { [STATEMENT]: 'granted' },
      evidence,
      'iphash',
      target
    );

    expect(await count(account.adapter, 'user_consent_records')).toBe(1);
    expect(
      await count(account.adapter, "core_audit_events WHERE event_category = 'consent_item'")
    ).toBe(1);
    expect(await count(metadata.adapter, 'user_consent_records')).toBe(0);
    expect(
      await count(metadata.adapter, "core_audit_events WHERE event_category = 'consent_item'")
    ).toBe(0);
  });

  it('rolls the record back when the history write fails', async () => {
    account.db.exec(
      "CREATE TRIGGER injected_history_failure BEFORE INSERT ON core_audit_events BEGIN SELECT RAISE(ABORT, 'injected_history_failure'); END;"
    );
    await expect(
      processConsentItemDecisions(
        stores,
        TENANT,
        USER,
        { [STATEMENT]: 'granted' },
        evidence,
        'iphash',
        target
      )
    ).rejects.toThrow('injected_history_failure');
    expect(await count(account.adapter, 'user_consent_records')).toBe(0);
    expect(
      await count(account.adapter, "core_audit_events WHERE event_category = 'consent_item'")
    ).toBe(0);
  });

  it('keeps the document hash and the retention snapshot of the metadata definition', async () => {
    await processConsentItemDecisions(
      stores,
      TENANT,
      USER,
      { [STATEMENT]: 'granted' },
      evidence,
      'iphash',
      target
    );

    const [record] = await listUserStatementConsentRecords(account.adapter, TENANT, USER);
    expect(record).toMatchObject({
      version_id: VERSION_ID,
      content_hash: HASH,
      record_retention_days_snapshot: 30,
      reconsent_interval_days_snapshot: 90,
    });
    const [history] = await account.adapter.query<{ payload_json: string }>(
      `SELECT payload_json FROM core_audit_events WHERE event_category = 'consent_item'`
    );
    expect(
      (JSON.parse(history.payload_json) as { content_hash_after?: string }).content_hash_after
    ).toBe(HASH);
  });

  it('withdraws a grant, keeping the hash of what had been agreed to', async () => {
    const grant = { [STATEMENT]: 'granted' as const };
    const deny = { [STATEMENT]: 'denied' as const };
    await processConsentItemDecisions(stores, TENANT, USER, grant, evidence, 'iphash', target);
    await processConsentItemDecisions(stores, TENANT, USER, deny, evidence, 'iphash', target);

    const [record] = await listUserStatementConsentRecords(account.adapter, TENANT, USER);
    expect(record).toMatchObject({ status: 'withdrawn', content_hash: HASH });
    const history = await account.adapter.query<{
      action: string;
      payload_json: string;
    }>(
      `SELECT event_type AS action, payload_json
         FROM core_audit_events
        WHERE event_category = 'consent_item'
        ORDER BY created_at, event_type`
    );
    expect(history.map((row) => row.action).sort()).toEqual(['granted', 'withdrawn']);
    expect(
      history.every(
        (row) =>
          (JSON.parse(row.payload_json) as { content_hash_after?: string }).content_hash_after ===
          HASH
      )
    ).toBe(true);
  });

  it('enforces the withdrawal setting of the metadata definition', async () => {
    await metadata.adapter.execute(`UPDATE consent_statements SET withdrawal_allowed = 0`);
    const grant = { [STATEMENT]: 'granted' as const };
    const deny = { [STATEMENT]: 'denied' as const };
    const locked = {
      [STATEMENT]: { ...target[STATEMENT], withdrawal_allowed: false },
    };
    await processConsentItemDecisions(stores, TENANT, USER, grant, evidence, 'iphash', locked);
    await processConsentItemDecisions(stores, TENANT, USER, deny, evidence, 'iphash', locked);

    const [record] = await listUserStatementConsentRecords(account.adapter, TENANT, USER);
    expect(record.status).toBe('granted');
  });

  it('records a refusal with the hash of the document that was shown', async () => {
    await processConsentItemDecisions(
      stores,
      TENANT,
      USER,
      { [STATEMENT]: 'denied' },
      evidence,
      'iphash',
      target
    );

    const [record] = await listUserStatementConsentRecords(account.adapter, TENANT, USER);
    expect(record).toMatchObject({ status: 'denied', content_hash: HASH });
  });

  it('records a refusal of a newer version against that version and its hash', async () => {
    const NEW_VERSION_ID = 'version-terms-2';
    await account.adapter.execute(
      `INSERT INTO user_consent_records(id,tenant_id,user_id,statement_id,version_id,version,status,created_at,updated_at,content_hash)
       VALUES('legacy-expired',?,?,?,?,?,'expired',1,1,?)`,
      [TENANT, USER, STATEMENT, VERSION_ID, '20261025', HASH]
    );
    await metadata.adapter.execute(`UPDATE consent_statement_versions SET is_current = 0`);
    await metadata.adapter.execute(
      `INSERT INTO consent_statement_versions(id,tenant_id,statement_id,version,effective_at,status,is_current,content_hash,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [NEW_VERSION_ID, TENANT, STATEMENT, '20261101', 1, 'active', 1, 'c'.repeat(64), 1, 1]
    );

    await processConsentItemDecisions(
      stores,
      TENANT,
      USER,
      { [STATEMENT]: 'denied' },
      evidence,
      'iphash',
      { [STATEMENT]: { version_id: NEW_VERSION_ID, version: '20261101' } }
    );

    const [record] = await listUserStatementConsentRecords(account.adapter, TENANT, USER);
    expect(record).toMatchObject({
      status: 'denied',
      version_id: NEW_VERSION_ID,
      version: '20261101',
      content_hash: 'c'.repeat(64),
    });
    const [latest] = await account.adapter.query<{ payload_json: string }>(
      `SELECT payload_json
         FROM core_audit_events
        WHERE event_category = 'consent_item' AND event_type = 'denied'`
    );
    expect(JSON.parse(latest.payload_json)).toMatchObject({
      version_id_after: NEW_VERSION_ID,
      content_hash_after: 'c'.repeat(64),
    });
  });

  it('writes nothing when the definition cannot be found', async () => {
    await metadata.adapter.execute(`DELETE FROM consent_statement_versions`);
    await processConsentItemDecisions(stores, TENANT, USER, { [STATEMENT]: 'granted' }, evidence);

    expect(await count(account.adapter, 'user_consent_records')).toBe(0);
  });

  it('transitions a pre-existing legacy record cleanly and advances its CAS revision', async () => {
    await account.adapter.execute(
      "INSERT INTO user_consent_records(id,tenant_id,user_id,statement_id,version_id,version,status,created_at,updated_at) VALUES('legacy',?,?,?,?,?,'withdrawn',1,1)",
      [TENANT, USER, STATEMENT, VERSION_ID, '20261025']
    );
    await processConsentItemDecisions(
      stores,
      TENANT,
      USER,
      { [STATEMENT]: 'granted' },
      evidence,
      undefined,
      target
    );
    expect(
      await account.adapter.queryOne(
        'SELECT id, status, revision, withdrawal_generation FROM user_consent_records'
      )
    ).toEqual({
      id: 'legacy',
      status: 'granted',
      revision: 2,
      withdrawal_generation: 0,
    });
  });

  it('recovers a committed batch with a lost acknowledgement without duplicating history', async () => {
    const batch = account.adapter.batch.bind(account.adapter);
    let lose = true;
    account.adapter.batch = async (statements) => {
      const result = await batch(statements);
      if (lose) {
        lose = false;
        throw new Error('lost_ack');
      }
      return result;
    };
    await processConsentItemDecisions(
      stores,
      TENANT,
      USER,
      { [STATEMENT]: 'granted' },
      evidence,
      undefined,
      target
    );
    expect(
      await count(account.adapter, "core_audit_events WHERE event_category = 'consent_item'")
    ).toBe(1);
    expect(
      await count(account.adapter, "idempotency_records WHERE scope = 'statement_consent'")
    ).toBe(1);
  });

  it('refuses unsupported backends before making any account writes', async () => {
    const unsupported = { ...account.adapter, getType: () => 'dsql' };
    await expect(
      processConsentItemDecisions(
        { metadata: metadata.adapter, account: unsupported },
        TENANT,
        USER,
        { [STATEMENT]: 'granted' },
        evidence,
        undefined,
        target
      )
    ).rejects.toThrow('statement_consent_atomic_backend_unsupported');
    expect(await count(account.adapter, 'user_consent_records')).toBe(0);
    expect(
      await count(account.adapter, "core_coordination_state WHERE namespace = 'schema_metadata'")
    ).toBe(0);
  });

  it('withdraws retained evidence atomically after definition removal and audits the admin actor', async () => {
    await processConsentItemDecisions(
      stores,
      TENANT,
      USER,
      { [STATEMENT]: 'granted' },
      evidence,
      undefined,
      target
    );
    await metadata.adapter.execute('DELETE FROM consent_statement_versions');
    await metadata.adapter.execute('DELETE FROM consent_statements');
    expect(
      await withdrawStatementConsent(stores, TENANT, USER, STATEMENT, {
        actor: { id: 'admin-a', type: 'admin' },
      })
    ).toBe('withdrawn');
    expect(
      await account.adapter.queryOne('SELECT status,content_hash FROM user_consent_records')
    ).toEqual({ status: 'withdrawn', content_hash: HASH });
    const audit = await account.adapter.queryOne<{ payload_json: string }>(
      "SELECT payload_json FROM core_audit_events WHERE event_category = 'consent_item' AND event_type = 'withdrawn'"
    );
    expect(
      (JSON.parse(audit?.payload_json ?? '{}') as { metadata_json?: string }).metadata_json
    ).toBe(JSON.stringify({ initiated_by: 'admin', actor_id: 'admin-a' }));
  });

  it('keeps withdrawal available after a statement guard closes, while rejecting further grants', async () => {
    await processConsentItemDecisions(
      stores,
      TENANT,
      USER,
      { [STATEMENT]: 'granted' },
      evidence,
      undefined,
      target
    );
    await projectStatementConsentGeneration(account.adapter, TENANT, {
      statement_id: STATEMENT,
      definition_generation: 0,
      closed_generation: 0,
      mode: 'closed',
    });
    await expect(
      processConsentItemDecisions(
        stores,
        TENANT,
        USER,
        { [STATEMENT]: 'granted' },
        evidence,
        undefined,
        target
      )
    ).rejects.toThrow('statement_consent_transition_rejected');
    expect(
      await withdrawStatementConsent(stores, TENANT, USER, STATEMENT, {
        actor: { id: 'admin-a', type: 'admin' },
      })
    ).toBe('withdrawn');
  });

  it('refuses restored keys without the target guard identity instead of trusting a new identity', async () => {
    await account.adapter.execute(
      "INSERT INTO user_consent_records(id,record_kind,tenant_id,user_id,account_id,statement_id,version_id,version,status,created_at,updated_at) VALUES('restored-rec','statement',?,?,'source-account',?,?,'20261025','granted',1,1)",
      [TENANT, USER, STATEMENT, VERSION_ID]
    );
    await expect(
      processConsentItemDecisions(
        stores,
        TENANT,
        USER,
        { [STATEMENT]: 'granted' },
        evidence,
        undefined,
        target
      )
    ).rejects.toThrow('statement_consent_restore_rebind_required');
    expect(
      await count(account.adapter, "core_coordination_state WHERE namespace = 'schema_metadata'")
    ).toBe(0);
  });

  it.each(['put', 'delete'])(
    'rejects activation after a concurrent draft localization %s',
    async (action) => {
      const initialLocs = JSON.stringify({
        en: {
          id: 'draft-loc',
          title: 'Terms',
          description: 'Terms',
          document_url: 'https://example.com/old',
          inline_content: null,
          processing_purpose: null,
          withdrawal_impact: null,
          created_at: 1,
          updated_at: 1,
        },
      });
      const updatedLocs = JSON.stringify({
        en: {
          id: 'draft-loc',
          title: 'Terms',
          description: 'Terms',
          document_url: 'https://example.com/new',
          inline_content: null,
          processing_purpose: null,
          withdrawal_impact: null,
          created_at: 1,
          updated_at: 2,
        },
      });
      await metadata.adapter.execute(
        `INSERT INTO consent_statement_versions(id,tenant_id,statement_id,version,effective_at,status,localizations_json,created_at,updated_at)
      VALUES('draft',?,?,'20261029',1,'draft',?,1,1)`,
        [TENANT, STATEMENT, initialLocs]
      );
      const batch = metadata.adapter.batch.bind(metadata.adapter);
      let race = true;
      const racing: DatabaseAdapter = {
        ...metadata.adapter,
        batch: async (statements) => {
          if (race) {
            race = false;
            await batch([
              {
                sql: "UPDATE consent_statement_versions SET updated_at=updated_at+1, localizations_json=? WHERE id='draft' AND tenant_id=?",
                params: [action === 'put' ? updatedLocs : '{}', TENANT],
              },
            ]);
          }
          return batch(statements);
        },
      };
      await expect(activateVersion(racing, TENANT, STATEMENT, 'draft')).rejects.toThrow(
        'document_changed'
      );
      expect(
        await metadata.adapter.queryOne(
          "SELECT status,is_current,content_hash FROM consent_statement_versions WHERE id='draft'"
        )
      ).toEqual({ status: 'draft', is_current: 0, content_hash: null });
      expect(
        await metadata.adapter.queryOne(
          'SELECT is_current FROM consent_statement_versions WHERE id=?',
          [VERSION_ID]
        )
      ).toEqual({ is_current: 1 });
      expect(
        await metadata.adapter.queryOne('SELECT definition_generation FROM consent_statements')
      ).toEqual({ definition_generation: 0 });
      expect(
        await metadata.adapter.query(
          "SELECT * FROM core_coordination_state WHERE namespace = 'schema_metadata' AND lease_owner IS NOT NULL"
        )
      ).toEqual([]);
    }
  );

  it('rolls activation and generation back when durable projection enqueue fails', async () => {
    await metadata.adapter.execute(
      `UPDATE consent_statement_versions
          SET localizations_json = ?
        WHERE tenant_id = ? AND id = ?`,
      [
        JSON.stringify({
          en: {
            id: 'loc',
            title: 'Terms',
            description: 'Terms',
            document_url: null,
            inline_content: null,
            processing_purpose: null,
            withdrawal_impact: null,
            created_at: 1,
            updated_at: 1,
          },
        }),
        TENANT,
        VERSION_ID,
      ]
    );
    metadata.db.exec(
      "CREATE TRIGGER injected_enqueue_failure BEFORE INSERT ON core_coordination_state BEGIN SELECT RAISE(ABORT,'enqueue_failure'); END;"
    );
    await expect(activateVersion(metadata.adapter, TENANT, STATEMENT, VERSION_ID)).rejects.toThrow(
      'enqueue_failure'
    );
    expect(
      await metadata.adapter.queryOne('SELECT definition_generation FROM consent_statements')
    ).toEqual({ definition_generation: 0 });
    expect(
      await metadata.adapter.queryOne(
        'SELECT content_hash,is_current FROM consent_statement_versions'
      )
    ).toEqual({ content_hash: HASH, is_current: 1 });
  });

  it('normalizes string BIGINT values at every account and metadata read boundary', async () => {
    const strings = (adapter: DatabaseAdapter): DatabaseAdapter => ({
      ...adapter,
      queryOne: async <T>(...args: Parameters<DatabaseAdapter['queryOne']>): Promise<T | null> => {
        const value = await adapter.queryOne<T>(...args);
        return value && typeof value === 'object'
          ? (Object.fromEntries(
              Object.entries(value).map(([key, entry]) => [
                key,
                typeof entry === 'number' ? String(entry) : entry,
              ])
            ) as T)
          : value;
      },
    });
    const stringStores = { metadata: strings(metadata.adapter), account: strings(account.adapter) };
    await processConsentItemDecisions(
      stringStores,
      TENANT,
      USER,
      { [STATEMENT]: 'granted' },
      evidence,
      undefined,
      target
    );
    await processConsentItemDecisions(
      stringStores,
      TENANT,
      USER,
      { [STATEMENT]: 'denied' },
      evidence,
      undefined,
      target
    );
    expect(
      await account.adapter.queryOne(
        'SELECT revision, withdrawal_generation, record_retention_days_snapshot FROM user_consent_records'
      )
    ).toEqual({
      revision: 2,
      withdrawal_generation: 1,
      record_retention_days_snapshot: 30,
    });
  });

  it('bumps the definition generation and durably queues projection with version activation', async () => {
    await metadata.adapter.execute(
      `UPDATE consent_statement_versions
          SET localizations_json = ?
        WHERE tenant_id = ? AND id = ?`,
      [
        JSON.stringify({
          en: {
            id: 'loc',
            title: 'Terms',
            description: 'Terms',
            document_url: null,
            inline_content: null,
            processing_purpose: null,
            withdrawal_impact: null,
            created_at: 1,
            updated_at: 1,
          },
        }),
        TENANT,
        VERSION_ID,
      ]
    );
    await activateVersion(metadata.adapter, TENANT, STATEMENT, VERSION_ID);
    expect(
      await metadata.adapter.queryOne(
        'SELECT definition_generation FROM consent_statements WHERE id=?',
        [STATEMENT]
      )
    ).toEqual({ definition_generation: 1 });
    expect(
      await metadata.adapter.queryOne(
        `SELECT epoch_or_version AS definition_generation,
                correlation_id AS cursor_binding_ref
           FROM core_coordination_state
          WHERE namespace = 'schema_metadata' AND lease_owner IS NOT NULL`
      )
    ).toEqual({ definition_generation: 1, cursor_binding_ref: null });
  });
});
