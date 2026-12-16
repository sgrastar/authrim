import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { freshInstallMigrationFiles } from '../../migrations/fresh-install-files';
import { verifyActivatedDatabaseRows } from '../../startup/live-database-verification';
import { verifyActivatedLoginProjections } from '../../startup/live-login-projections';
import { expect, it, vi } from 'vitest';
import type { PortableSqliteRow } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-dataset-inspector';
import { renderPortableMigrationSql } from '../../../../ar-lib-core/src/migrations/sql-portability';
import type { VerifiedTenantBackupV2 } from '../backup-reader';
import {
  assertPostgresBackupProjectionSupported,
  UnsupportedPostgresBackupProjectionError,
  readPostgresFamilyStagingReceipt,
  restoreVerifiedPostgresFamily,
  type PostgresFamilyStagingReceiptRow,
  validatePostgresFamilyStagingReceiptRow,
  verifyPostgresFamilyStagingRows,
} from '../postgres-restore';
import { POSTGRES_RESTORE_TABLE_CONTRACTS } from '../postgres-restore-table-contract';
import { POSTGRES_RESTORE_EXTENSION_CONTRACTS } from '../postgres-restore-extension-contract';
import { expectPostgresRestoreReceiptTables } from './postgres-restore-receipt-expectations';
import { dropTestDatabase } from '../../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const run = databaseUrl ? it : it.skip;
const now = 1_780_000_000_000;

function urlFor(name: string): string {
  if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function withFamilyDatabase<T>(
  family: 'core' | 'pii',
  runTest: (connectionString: string, client: Client) => Promise<T>
): Promise<T> {
  if (!databaseUrl) throw new Error('AUTHRIM_AWS_TEST_DATABASE_URL is required');
  const name = `aws_restore_${family}_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: databaseUrl });
  const client = new Client({ connectionString: urlFor(name) });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    try {
      await client.connect();
      const migrations = new URL(
        `../../../../../migrations/${family}/postgresql/`,
        import.meta.url
      );
      for (const file of freshInstallMigrationFiles(await readdir(migrations))) {
        await client.query<Record<string, unknown>>('SET search_path TO public');
        await client.query<Record<string, unknown>>(
          renderPortableMigrationSql(await readFile(new URL(file, migrations), 'utf8'), 'postgres')
        );
      }
      await client.query<Record<string, unknown>>('SET search_path TO public');
      return await runTest(urlFor(name), client);
    } finally {
      await client.end();
      await dropTestDatabase(admin, name);
    }
  } finally {
    await admin.end();
  }
}

type Tagged = readonly ['text' | 'integer' | 'null', string | null];
function row(datasetId: string, values: Record<string, Tagged>): PortableSqliteRow {
  const spec = [...POSTGRES_RESTORE_TABLE_CONTRACTS, ...POSTGRES_RESTORE_EXTENSION_CONTRACTS].find(
    (entry) => entry.datasetId === datasetId
  );
  if (!spec) throw new Error(`unknown test table ${datasetId}`);
  return Object.fromEntries(
    spec.columns.map((column) => [column, values[column] ?? ['null', null]])
  );
}

const t = (value: string): Tagged => ['text', value];
const i = (value: number | string): Tagged => ['integer', String(value)];

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
    .join(',')}}`;
}
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function backup(
  family: 'core' | 'pii',
  rows: Readonly<Record<string, readonly PortableSqliteRow[]>>,
  extra?: Readonly<Record<string, readonly PortableSqliteRow[]>>
): VerifiedTenantBackupV2 {
  const all = { ...rows, ...extra };
  const descriptors = POSTGRES_RESTORE_TABLE_CONTRACTS.filter((spec) => spec.family === family).map(
    (spec) => ({
      id: spec.datasetId,
      module: 'users',
      kind: 'users',
      store: 'database',
      schemaVersion: 1,
      disposition: 'include',
    })
  );
  for (const id of Object.keys(extra ?? {})) {
    descriptors.push({
      id,
      module: 'users',
      kind: 'users',
      store: 'database',
      schemaVersion: 1,
      disposition: 'include',
    });
  }
  return {
    manifest: {
      formatVersion: 1,
      bundleId: 'a'.repeat(32),
      snapshotId: 'snapshot-a',
      inventoryDigestSha256: 'b'.repeat(64),
      source: { tenantId: 'tenant-a', issuer: 'https://idp.example.test', productVersion: '0.4.2' },
      boundaryUnixMs: now,
      selection: {} as never,
      datasets: descriptors as never,
    },
    dataset(id) {
      const entries = all[id] ?? [];
      const encoded = entries.map((entry) => JSON.stringify(entry));
      return {
        id,
        rows: encoded.length,
        bytes: encoded.reduce(
          (total, item) => total + new TextEncoder().encode(item).byteLength + 1,
          0
        ),
        async readNextRow(cursor) {
          const index = cursor === null ? 0 : Number(cursor);
          const rowJson = encoded[index];
          return rowJson === undefined ? null : { rowJson, nextCursor: String(index + 1) };
        },
      };
    },
    async close() {},
  };
}

function tenantRow(): PortableSqliteRow {
  return row('core.tenants', {
    id: t('tenant-a'),
    tenant_code: t('tenant-a'),
    tenant_key: t('tenant-a'),
    name: t('Tenant A'),
    is_default: i(0),
    created_at: i(now),
    updated_at: i(now),
    lifecycle_state: t('active'),
    isolation_policy: t('tenant_exclusive'),
    settings_json: t('{}'),
    lookup_retention_policy_json: t('{"retention_days":180,"policy_generation":1}'),
    sign_in_confirmation_policies_json: t('[]'),
  });
}

function providerRow(tenantId = 'tenant-a'): PortableSqliteRow {
  return row('core.external_identity_providers', {
    id: t('provider-a'),
    tenant_id: t(tenantId),
    name: t('SP'),
    protocol: t('saml_sp'),
    provider_type: t('saml_sp'),
    entity_id: t('https://sp.example.test/metadata'),
    config_json: t('{"entityId":"https://sp.example.test/metadata"}'),
    trust_policy_json: t('{}'),
    enabled: i(1),
    priority: i(0),
    auto_link_email: i(1),
    jit_provisioning: i(1),
    require_email_verified: i(1),
    always_fetch_userinfo: i(0),
    enable_sso: i(1),
    use_request_object: i(0),
    created_at: i(now),
    updated_at: i(now),
  });
}

function personRows(): Record<string, readonly PortableSqliteRow[]> {
  return {
    'core.identity_subjects': [
      row('core.identity_subjects', {
        id: t('subject-a'),
        tenant_id: t('tenant-a'),
        subject_type: t('person'),
        lifecycle_state: t('active'),
        primary_account_id: t('account:alice'),
        profile_json: t('{}'),
        provenance_json: t('{}'),
        version: i(1),
        created_at: i(now),
        updated_at: i(now),
      }),
    ],
    'core.identity_accounts': [
      row('core.identity_accounts', {
        id: t('account:alice'),
        tenant_id: t('tenant-a'),
        account_type: t('user'),
        lifecycle_state: t('active'),
        user_id: t('alice'),
        primary_subject_id: t('subject-a'),
        directory_publication_state: t('active'),
        account_route_generation: i(7),
        registration_state: t('registered'),
        email_verified: i(1),
        phone_number_verified: i(0),
        legal_hold_active: i(0),
        legal_hold_state: t('inactive'),
        legal_hold_generation: i(1),
        pii_field_keys_json: t('[]'),
        custom_fields_json: t('{}'),
        support_context_version: i(0),
        launcher_favorites_json: t('[]'),
        version: i(1),
        created_at: i(now),
        updated_at: i(now),
      }),
    ],
    'core.passkeys': [
      row('core.passkeys', {
        id: t('passkey-a'),
        tenant_id: t('tenant-a'),
        user_id: t('alice'),
        credential_id: t('credential-a'),
        public_key: t('public-key-a'),
        counter: i(5),
        created_at: i(now),
        rp_id: t('idp.example.test'),
      }),
    ],
    'core.contact_points': [
      row('core.contact_points', {
        id: t('contact-a'),
        tenant_id: t('tenant-a'),
        subject_id: t('subject-a'),
        account_id: t('account:alice'),
        contact_type: t('email'),
        purpose: t('primary'),
        value_storage_ref: t('account_pii_records:alice:email'),
        search_indexes_json: t('[]'),
        is_primary: i(1),
        verification_state: t('verified'),
        verifications_json: t('[]'),
        lifecycle_state: t('active'),
        created_at: i(now),
        updated_at: i(now),
      }),
    ],
  };
}

function loginUiRow(): PortableSqliteRow {
  return row('core.oauth_clients', {
    tenant_id: t('tenant-a'),
    client_id: t('login-ui'),
    enabled: i(1),
    client_name: t('Login UI'),
    redirect_uris: t('[]'),
    grant_types: t('["authorization_code"]'),
    response_types: t('["code"]'),
    token_exchange_allowed: i(0),
    client_credentials_allowed: i(0),
    is_trusted: i(0),
    skip_consent: i(0),
    allow_claims_without_scope: i(0),
    asc_enabled: i(0),
    asc_protected_request_required: i(0),
    asc_sao_enabled: i(0),
    asc_transformed_claims_enabled: i(0),
    backchannel_user_code_parameter: i(0),
    backchannel_logout_session_required: i(0),
    frontchannel_logout_session_required: i(0),
    require_pkce: i(0),
    browser_refresh_token_policy: t('disabled'),
    tls_client_certificate_bound_access_tokens: i(0),
    trust_policy_json: t('{}'),
    created_at: i(now),
    updated_at: i(now),
  });
}

function originRow(): PortableSqliteRow {
  return row('core.web_origin_registry', {
    id: t('origin-a'),
    tenant_id: t('tenant-a'),
    client_id: t('login-ui'),
    origin: t('https://idp.example.test'),
    cors_allowed: i(1),
    handoff_allowed: i(1),
    iframe_allowed: i(0),
    is_active: i(1),
    created_at: i(now),
    updated_at: i(now),
  });
}

run(
  'commits Core rows and source Login UI supplement under one rereadable staging receipt',
  async () => {
    await withFamilyDatabase('core', async (connectionString, client) => {
      const source = backup('core', {
        'core.tenants': [tenantRow()],
        'core.external_identity_providers': [providerRow()],
        ...personRows(),
      });
      const targetId = randomUUID();
      const receipt = await restoreVerifiedPostgresFamily({
        backup: source,
        family: 'core',
        tenantId: 'tenant-a',
        targetId,
        connectionString,
        supplementalRows: {
          'core.oauth_clients': [loginUiRow()],
          'core.web_origin_registry': [originRow()],
        },
      });
      expect(receipt.status).toBe('committed_staging');
      expect(
        receipt.tables.find((entry) => entry.datasetId === 'core.oauth_clients')?.rowCount
      ).toBe(1);
      expect(
        receipt.tables.find((entry) => entry.datasetId === 'core.identity_accounts')?.rowCount
      ).toBe(1);
      expect(
        (
          await client.query<{ account_route_generation: string }>(
            "SELECT account_route_generation FROM identity_accounts WHERE id='account:alice'"
          )
        ).rows[0].account_route_generation
      ).toBe('7');
      expect(await readPostgresFamilyStagingReceipt({ connectionString, targetId })).toEqual(
        receipt
      );
      const journalRow = (
        await client.query<PostgresFamilyStagingReceiptRow>(
          'SELECT target_id,tenant_id,family,receipt_json FROM authrim_aws_import_staging WHERE target_id=$1',
          [targetId]
        )
      ).rows[0];
      expect(validatePostgresFamilyStagingReceiptRow(journalRow, targetId)).toEqual(receipt);
      expect(() =>
        validatePostgresFamilyStagingReceiptRow({ ...journalRow, tenant_id: 'tenant-b' }, targetId)
      ).toThrow('aws_postgres_restore_invalid');
      expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(
        receipt
      );
      await client.query<Record<string, unknown>>(
        "UPDATE identity_accounts SET updated_at=updated_at+1 WHERE id='account:alice'"
      );
      await client.query<Record<string, unknown>>(
        "UPDATE passkeys SET counter=counter+1 WHERE user_id='alice'"
      );
      await expect(verifyPostgresFamilyStagingRows({ connectionString, targetId })).rejects.toThrow(
        'aws_postgres_restore_invalid'
      );
      expect(
        await verifyPostgresFamilyStagingRows({
          connectionString,
          targetId,
          skipDatasetIds: ['core.identity_accounts', 'core.passkeys'],
        })
      ).toEqual(receipt);
      await expect(
        verifyPostgresFamilyStagingRows({
          connectionString,
          targetId,
          skipDatasetIds: ['core.passkeys', 'core.passkeys'],
        })
      ).rejects.toThrow('aws_postgres_restore_invalid');
      await client.query<Record<string, unknown>>(
        `INSERT INTO tenants
           (id, tenant_code, tenant_key, name, is_default, created_at, updated_at,
            lifecycle_state, isolation_policy)
         VALUES ('tenant-b', 'tenant-b', 'tenant-b', 'Tenant B', 0, 1, 1,
                 'active', 'tenant_exclusive')`
      );
      await expect(
        verifyPostgresFamilyStagingRows({
          connectionString,
          targetId,
          skipDatasetIds: ['core.identity_accounts', 'core.passkeys'],
        })
      ).rejects.toThrow('aws_postgres_restore_invalid');
      await client.query<Record<string, unknown>>("DELETE FROM tenants WHERE id='tenant-b'");
      expect(
        (
          await client.query<Record<string, unknown>>(
            'SELECT tenant_id, client_id FROM web_origin_registry'
          )
        ).rows
      ).toEqual([expect.objectContaining({ tenant_id: 'tenant-a', client_id: 'login-ui' })]);
      await expect(
        restoreVerifiedPostgresFamily({
          backup: source,
          family: 'core',
          tenantId: 'tenant-a',
          targetId: randomUUID(),
          connectionString,
        })
      ).rejects.toThrow('aws_postgres_restore_invalid');
      expect(await readPostgresFamilyStagingReceipt({ connectionString, targetId })).toEqual(
        receipt
      );
      await client.query<Record<string, unknown>>(
        "UPDATE external_identity_providers SET name='changed' WHERE id='provider-a'"
      );
      await expect(
        verifyPostgresFamilyStagingRows({
          connectionString,
          targetId,
          skipDatasetIds: ['core.identity_accounts', 'core.passkeys'],
        })
      ).rejects.toThrow('aws_postgres_restore_invalid');
    });
  }
);

run.each([false, true])(
  'restores Related Origin Requests configuration with legacy=%s',
  async (legacy) => {
    await withFamilyDatabase('core', async (connectionString, client) => {
      const oauthClient = { ...loginUiRow() };
      const origins = '["https://rp.example.test"]';
      if (legacy) delete oauthClient.webauthn_related_origins;
      else oauthClient.webauthn_related_origins = ['text', origins];
      const targetId = randomUUID();
      const receipt = await restoreVerifiedPostgresFamily({
        backup: backup('core', {
          'core.tenants': [tenantRow()],
          'core.oauth_clients': [oauthClient],
        }),
        family: 'core',
        tenantId: 'tenant-a',
        targetId,
        connectionString,
      });
      const restored = await client.query<{ webauthn_related_origins: string | null }>(
        "SELECT webauthn_related_origins FROM oauth_clients WHERE client_id='login-ui'"
      );
      expect(restored.rows[0].webauthn_related_origins).toBe(legacy ? null : origins);
      expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(
        receipt
      );
      if (legacy) {
        // Recreate the receipt stored before migration 023, then apply that migration's NULL.
        const text = JSON.stringify([
          JSON.stringify(['tenant-a', 'login-ui']),
          Object.values(oauthClient).map((cell) => cell[1]),
        ]);
        const targetSha256 = sha256(`${new TextEncoder().encode(text).byteLength}:${text}`);
        const { digestSha256: _digest, ...body } = receipt;
        body.tables = body.tables.map((table) =>
          table.datasetId === 'core.oauth_clients' ? { ...table, targetSha256 } : table
        );
        const historical = { ...body, digestSha256: sha256(stableJson(body)) };
        await client.query(
          'UPDATE authrim_aws_import_staging SET receipt_json=$1 WHERE target_id=$2',
          [JSON.stringify(historical), targetId]
        );
        expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(
          historical
        );
        // An old receipt cannot conceal a newly enabled related origin or any other edit.
        await client.query('UPDATE oauth_clients SET webauthn_related_origins=$1', [origins]);
        await expect(
          verifyPostgresFamilyStagingRows({ connectionString, targetId })
        ).rejects.toThrow('aws_postgres_restore_invalid');
        await client.query(
          "UPDATE oauth_clients SET webauthn_related_origins=NULL, client_name='changed'"
        );
        await expect(
          verifyPostgresFamilyStagingRows({ connectionString, targetId })
        ).rejects.toThrow('aws_postgres_restore_invalid');
      }
    });
  }
);

run(
  'accepts an older status list receipt only where migration 010 left the HAIP flag',
  async () => {
    await withFamilyDatabase('core', async (connectionString, client) => {
      const list = (id: string) => {
        const value = row('core.status_lists', {
          internal_id: t(`${id}-internal`),
          public_id: t(id),
          tenant_id: t('tenant-a'),
          purpose: t('revocation'),
          encoded_list: t('eJwDAAAAAAE'),
          capacity: i(8),
          used_count: i(id === 'admin-list' ? 1 : 0),
          version: i(0),
          format: t('ietf_tsl_v1'),
          bits: i(2),
        });
        delete (value as Record<string, unknown>).haip_signing_required;
        return value;
      };
      const credential = row('core.issued_credentials', {
        internal_id: t('cred-internal'),
        public_id: t('cred'),
        tenant_id: t('tenant-a'),
        user_id: t('admin-1'),
        credential_type: t('https://authrim.com/credentials/admin/v1'),
        format: t('dc+sd-jwt'),
        claims: t('{}'),
        status: t('active'),
        status_list_id: t('admin-list'),
        status_list_internal_id: t('admin-list-internal'),
        status_list_index: i(3),
        created_at: i(1),
        updated_at: i(1),
      });
      const lists = [list('admin-list'), list('other-list')];
      const targetId = randomUUID();
      const receipt = await restoreVerifiedPostgresFamily({
        backup: backup(
          'core',
          { 'core.tenants': [tenantRow()] },
          { 'core.status_lists': lists, 'core.issued_credentials': [credential] }
        ),
        family: 'core',
        tenantId: 'tenant-a',
        targetId,
        connectionString,
      });
      // A list from an older backup is marked as migration 010 does: HAIP only for the list an
      // administrator credential references.
      expect(
        (
          await client.query<{ public_id: string; haip_signing_required: string }>(
            'SELECT public_id, haip_signing_required FROM status_lists ORDER BY public_id'
          )
        ).rows.map((entry) => [entry.public_id, Number(entry.haip_signing_required)])
      ).toEqual([
        ['admin-list', 1],
        ['other-list', 0],
      ]);

      // The receipt stored before migration 010, then the migration's own values on that database.
      const hash = createHash('sha256');
      for (const entry of [...lists].sort((a, b) =>
        String(a.internal_id[1]).localeCompare(String(b.internal_id[1]))
      )) {
        const text = JSON.stringify([
          JSON.stringify([entry.internal_id[1]]),
          Object.values(entry).map((cell) => cell[1]),
        ]);
        hash.update(`${new TextEncoder().encode(text).byteLength}:${text}`);
      }
      const { digestSha256: _digest, ...body } = receipt;
      body.tables = body.tables.map((table) =>
        table.datasetId === 'core.status_lists'
          ? { ...table, targetSha256: hash.digest('hex') }
          : table
      );
      const historical = { ...body, digestSha256: sha256(stableJson(body)) };
      await client.query(
        'UPDATE authrim_aws_import_staging SET receipt_json=$1 WHERE target_id=$2',
        [JSON.stringify(historical), targetId]
      );
      await client.query(
        "UPDATE status_lists SET haip_signing_required = 0 WHERE public_id = 'other-list'"
      );
      expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(
        historical
      );
      // The migration never leaves 0 on a list holding an administrator credential.
      await client.query(
        "UPDATE status_lists SET haip_signing_required = 0 WHERE public_id = 'admin-list'"
      );
      await expect(verifyPostgresFamilyStagingRows({ connectionString, targetId })).rejects.toThrow(
        'aws_postgres_restore_invalid'
      );
    });
  }
);

run.each([false, true])('restores SAML release consent labels with absent=%s', async (absent) => {
  await withFamilyDatabase('core', async (connectionString, client) => {
    const labels = '{"[\\"attribute\\",\\"mail\\",null]":"Email address"}';
    const consent = row('core.protocol_release_consents', {
      id: t('consent-1'),
      tenant_id: t('tenant-a'),
      protocol: t('saml'),
      user_id: t('user-1'),
      target_id: t('https://sp.example.test/metadata'),
      status: t('active'),
      consent_version: i(1),
      consent_generation: i(0),
      decision_revision: i(1),
      refused: i(0),
      presented_json: t('["[\\"attribute\\",\\"mail\\",null]"]'),
      approved_json: t('["[\\"attribute\\",\\"mail\\",null]"]'),
      declined_json: t('[]'),
      release_mode: t('once'),
      release_basis: t('user'),
      decided_at: i(now),
      revocation_generation: i(0),
      created_at: i(now),
      updated_at: i(now),
      ...(absent ? {} : { labels_json: t(labels) }),
    });
    const targetId = randomUUID();
    const receipt = await restoreVerifiedPostgresFamily({
      // An extension dataset: listed in the manifest beside the base tables.
      backup: backup(
        'core',
        { 'core.tenants': [tenantRow()] },
        { 'core.protocol_release_consents': [consent] }
      ),
      family: 'core',
      tenantId: 'tenant-a',
      targetId,
      connectionString,
    });
    expect(
      receipt.tables.find((table) => table.datasetId === 'core.protocol_release_consents')
    ).toMatchObject({ rowCount: 1 });
    const restored = await client.query<{ labels_json: string | null }>(
      "SELECT labels_json FROM protocol_release_consents WHERE user_id='user-1'"
    );
    expect(restored.rows[0].labels_json).toBe(absent ? null : labels);
    expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(receipt);
    if (absent) {
      await client.query('UPDATE protocol_release_consents SET labels_json=$1', [labels]);
      await expect(verifyPostgresFamilyStagingRows({ connectionString, targetId })).rejects.toThrow(
        'aws_postgres_restore_invalid'
      );
      await client.query(
        'UPDATE protocol_release_consents SET labels_json=NULL, declined_json=\'["x"]\''
      );
      await expect(verifyPostgresFamilyStagingRows({ connectionString, targetId })).rejects.toThrow(
        'aws_postgres_restore_invalid'
      );
    }
  });
});

run('rolls back all Core rows and journal on cross-tenant source data', async () => {
  await withFamilyDatabase('core', async (connectionString, client) => {
    const source = backup('core', {
      'core.tenants': [tenantRow()],
      'core.external_identity_providers': [providerRow('tenant-b')],
    });
    await expect(
      restoreVerifiedPostgresFamily({
        backup: source,
        family: 'core',
        tenantId: 'tenant-a',
        targetId: randomUUID(),
        connectionString,
      })
    ).rejects.toThrow('aws_postgres_restore_invalid');
    expect(
      (
        await client.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM tenants WHERE id='tenant-a'"
        )
      ).rows[0].count
    ).toBe(0);
    expect(
      (
        await client.query<{ marker: string | null }>(
          "SELECT to_regclass('authrim_aws_import_staging') AS marker"
        )
      ).rows[0].marker
    ).toBeNull();
  });
});

run('refuses an occupied tenant in a table outside the import allowlist', async () => {
  await withFamilyDatabase('core', async (connectionString, client) => {
    await client.query<Record<string, unknown>>(
      'CREATE TABLE extra_tenant_data (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)'
    );
    await client.query<Record<string, unknown>>(
      "INSERT INTO extra_tenant_data (id,tenant_id) VALUES ('old','tenant-a')"
    );
    await expect(
      restoreVerifiedPostgresFamily({
        backup: backup('core', { 'core.tenants': [tenantRow()] }),
        family: 'core',
        tenantId: 'tenant-a',
        targetId: randomUUID(),
        connectionString,
      })
    ).rejects.toThrow('aws_postgres_restore_invalid');
    expect(
      (
        await client.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM tenants WHERE id='tenant-a'"
        )
      ).rows[0].count
    ).toBe(0);
  });
});

run(
  'requires sourced account route generation and refuses unsupported nonempty SQL data',
  async () => {
    await withFamilyDatabase('core', async (connectionString, client) => {
      const account = row('core.identity_accounts', {
        id: t('account:alice'),
        tenant_id: t('tenant-a'),
        account_type: t('human'),
        lifecycle_state: t('active'),
        user_id: t('alice'),
        created_at: i(now),
        updated_at: i(now),
        directory_publication_state: t('active'),
        registration_state: t('registered'),
      });
      await expect(
        restoreVerifiedPostgresFamily({
          backup: backup('core', {
            'core.tenants': [tenantRow()],
            'core.identity_accounts': [account],
          }),
          family: 'core',
          tenantId: 'tenant-a',
          targetId: randomUUID(),
          connectionString,
        })
      ).rejects.toThrow('aws_postgres_restore_invalid');
      await expect(
        restoreVerifiedPostgresFamily({
          backup: backup(
            'core',
            { 'core.tenants': [tenantRow()] },
            {
              'core.unsupported_table': [{ id: t('unhandled') }],
            }
          ),
          family: 'core',
          tenantId: 'tenant-a',
          targetId: randomUUID(),
          connectionString,
        })
      ).rejects.toThrow('aws_postgres_restore_unsupported_datasets');
      expect(
        (
          await client.query<{ count: number }>(
            "SELECT count(*)::integer AS count FROM tenants WHERE id='tenant-a'"
          )
        ).rows[0].count
      ).toBe(0);
    });
  }
);

run('converts D1 JSON text to PII JSONB and keeps its target separate from Core', async () => {
  await withFamilyDatabase('pii', async (connectionString, client) => {
    const source = backup('pii', {
      'pii.account_pii_records': [
        row('pii.account_pii_records', {
          tenant_id: t('tenant-a'),
          account_id: t('account:alice'),
          user_id: t('alice'),
          subject_id: t('subject:alice'),
          lifecycle_state: t('active'),
          email: t('alice@example.test'),
          display_name: t('Alice'),
          claims_json: t('{}'),
          custom_attributes_json: t('{"z":1,"a":true}'),
          version: i(1),
          created_at: i(now),
          updated_at: i(now),
        }),
      ],
    });
    const targetId = randomUUID();
    const receipt = await restoreVerifiedPostgresFamily({
      backup: source,
      family: 'pii',
      tenantId: 'tenant-a',
      targetId,
      connectionString,
    });
    expect(
      receipt.tables.find((entry) => entry.datasetId === 'pii.account_pii_records')?.rowCount
    ).toBe(1);
    expect(
      JSON.parse(
        (
          await client.query<{ custom_attributes_json: string }>(
            "SELECT custom_attributes_json FROM account_pii_records WHERE user_id='alice'"
          )
        ).rows[0].custom_attributes_json
      )
    ).toEqual({ a: true, z: 1 });
    expect(await readPostgresFamilyStagingReceipt({ connectionString, targetId })).toEqual(receipt);
    expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(receipt);
    await expect(
      verifyPostgresFamilyStagingRows({
        connectionString,
        targetId,
        skipDatasetIds: ['core.passkeys'],
      })
    ).rejects.toThrow('aws_postgres_restore_invalid');
  });
});

// The real D1 engine supplies trigger-generated rows and native storage tags.
interface LocalSqlite {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    run(...values: (string | bigint | null)[]): unknown;
    setReadBigInts(enabled: boolean): void;
    all(...values: (string | bigint | null)[]): Array<Record<string, string | bigint | null>>;
  };
}
const sqliteModule = 'node:sqlite';
const { DatabaseSync } = (await import(sqliteModule)) as {
  DatabaseSync: new (path: string) => LocalSqlite;
};

async function actualSource(family: 'core' | 'pii', tenantId = 'tenant-a') {
  const db = new DatabaseSync(':memory:');
  try {
    const migrations = new URL(`../../../../../migrations/${family}/d1/`, import.meta.url);
    for (const file of freshInstallMigrationFiles(await readdir(migrations)))
      db.exec(
        renderPortableMigrationSql(await readFile(new URL(file, migrations), 'utf8'), 'sqlite')
      );
    const insert = (table: string, value: PortableSqliteRow) => {
      const columns = Object.keys(value);
      db.prepare(
        `INSERT INTO "${table}" (${columns.map((key) => `"${key}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`
      ).run(
        ...columns.map((key) =>
          value[key][0] === 'integer'
            ? BigInt(
                value[key][1] ??
                  (() => {
                    throw new Error('invalid_test_integer');
                  })()
              )
            : value[key][1]
        )
      );
    };
    if (family === 'core') {
      const initial = { 'core.tenants': [tenantRow()], ...personRows() };
      for (const [id, rows] of Object.entries(initial))
        for (const value of rows) {
          const replaced = Object.fromEntries(
            Object.entries(value).map(([key, tagged]) => [
              key,
              tagged[0] === 'text' && tagged[1] === 'tenant-a' ? t(tenantId) : tagged,
            ])
          );
          if (!(id === 'core.tenants' && tenantId === 'default')) insert(id.slice(5), replaced);
        }
      db.exec(`INSERT INTO legal_holds (id,tenant_id,subject_id,reason_code,created_by,created_at,updated_at)
        VALUES ('hold-a','${tenantId}','account:alice','litigation','operator-a',${now},${now});
        UPDATE identity_accounts
          SET legal_hold_active=1,legal_hold_state='active',active_legal_hold_id='hold-a',legal_hold_generation=2
          WHERE id='account:alice' AND tenant_id='${tenantId}';
        INSERT INTO "groups" (id,tenant_id,group_key,display_name,created_at,updated_at) VALUES ('z-parent','${tenantId}','parent','Parent',${now},${now});
        INSERT INTO "groups" (id,tenant_id,group_key,display_name,parent_group_id,created_at,updated_at) VALUES ('a-child','${tenantId}','child','Child','z-parent',${now},${now});
        INSERT INTO group_memberships (id,tenant_id,group_id,subject_id,assignment_source,source_ref,created_at,updated_at)
          VALUES ('gm-scim','${tenantId}','a-child','alice','scim','scim',${now},${now}),
                 ('gm-manual','${tenantId}','z-parent','alice','manual','',${now},${now});
        INSERT INTO dynamic_group_evaluations (tenant_id,eval_kind,eval_key,user_id,input_revision,updated_at)
          VALUES ('${tenantId}','user_evaluation','alice','alice',2,${now});
        INSERT INTO identity_onboarding_operations
          (operation_id,operation_kind,tenant_id,actor_id,idempotency_key,allocation_idempotency_key,request_hash,user_id,account_id,status,created_at,completed_at,updated_at)
          VALUES ('creation-a','account_creation','${tenantId}','operator-a','key-a','allocation-a','${'a'.repeat(64)}','alice','account:alice','succeeded',${now},${now},${now});
        INSERT INTO core_event_outbox
          (id,tenant_id,outbox_kind,topic,event_type,subject_type,subject_id,operation_id,status,payload_json,completed_at,created_at,updated_at)
          VALUES ('created-a','${tenantId}','account_lifecycle','account.lifecycle','account.created','account','account:alice','creation-a','succeeded','{"account_id":"account:alice"}',${now},${now},${now});
        INSERT INTO idempotency_records
          (id,tenant_id,scope,actor_id,method,path,idempotency_key,body_hash,status,response_status,response_body,created_at,updated_at,expires_at)
          VALUES ('request-a','${tenantId}','http_api','operator-a','POST','/users','key-a','${'b'.repeat(64)}','completed',201,'{"id":"alice"}',${now},${now},${now + 1000});`);
    } else {
      db.prepare(
        `INSERT INTO account_pii_records
        (tenant_id,account_id,user_id,subject_id,lifecycle_state,email,display_name,claims_json,custom_attributes_json,version,created_at,updated_at)
        VALUES (?,'account:alice','alice','subject:alice','active','alice@example.test','Alice','{}','{"precise":9007199254740993}',1,?,?)`
      ).run(tenantId, BigInt(now), BigInt(now));
    }
    const rows: Record<string, PortableSqliteRow[]> = {};
    const extensions: Record<string, PortableSqliteRow[]> = {};
    for (const spec of [
      ...POSTGRES_RESTORE_TABLE_CONTRACTS,
      ...POSTGRES_RESTORE_EXTENSION_CONTRACTS,
    ].filter((spec) => spec.family === family)) {
      const info = db.prepare(`PRAGMA table_info("${spec.table}")`);
      info.setReadBigInts(true);
      const columns = info.all();
      expect(columns.map((column) => String(column.name)).sort(), spec.datasetId).toEqual(
        [...spec.columns].sort()
      );
      expect(
        columns
          .filter((column) => typeof column.pk === 'bigint' && column.pk > 0n)
          .sort((left, right) => Number(left.pk) - Number(right.pk))
          .map((column) => String(column.name)),
        spec.datasetId
      ).toEqual(spec.primaryKey);
      const stmt = db.prepare(
        `SELECT * FROM "${spec.table}" WHERE "${spec.tenantColumn}"=? ORDER BY ${spec.primaryKey.map((key) => `"${key}"`).join(',')}`
      );
      stmt.setReadBigInts(true);
      const values = stmt.all(tenantId).map(
        (value) =>
          Object.fromEntries(
            spec.columns.map((key) => {
              const cell = value[key];
              return [
                key,
                cell === null
                  ? ['null', null]
                  : typeof cell === 'bigint'
                    ? ['integer', String(cell)]
                    : ['text', cell],
              ];
            })
          ) as PortableSqliteRow
      );
      (POSTGRES_RESTORE_EXTENSION_CONTRACTS.includes(spec) ? extensions : rows)[spec.datasetId] =
        values;
    }
    const result = backup(family, rows, extensions);
    result.manifest.source.tenantId = tenantId;
    return { backup: result, rows, extensions };
  } finally {
    db.close();
  }
}

run(
  'restores real D1 trigger rows, creation bookkeeping and group hierarchy without duplicate effects',
  async () => {
    const source = await actualSource('core');
    await withFamilyDatabase('core', async (connectionString, client) => {
      const targetId = randomUUID();
      const receipt = await restoreVerifiedPostgresFamily({
        backup: source.backup,
        family: 'core',
        tenantId: 'tenant-a',
        targetId,
        connectionString,
      });
      expect(receipt.projectionVersion).toBe(3);
      expectPostgresRestoreReceiptTables(
        receipt,
        source.backup.manifest.datasets.map((dataset) => dataset.id)
      );
      expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(
        receipt
      );
      expect(
        (
          await client.query<Record<string, unknown>>(
            `SELECT legal_hold_state,legal_hold_generation FROM identity_accounts WHERE id='account:alice'`
          )
        ).rows
      ).toEqual([{ legal_hold_state: 'active', legal_hold_generation: '2' }]);
      expect(
        (
          await client.query<Record<string, unknown>>(
            `SELECT parent_group_id FROM "groups" WHERE id='a-child'`
          )
        ).rows[0].parent_group_id
      ).toBe('z-parent');
      expect(
        receipt.tables.find((table) => table.datasetId === 'core.group_memberships')?.rowCount
      ).toBe(2);
      for (const id of [
        'core.identity_onboarding_operations',
        'core.core_event_outbox',
        'core.idempotency_records',
      ])
        expect(receipt.tables.find((table) => table.datasetId === id)?.rowCount).toBe(1);
      const before = (
        await client.query<Record<string, unknown>>(
          `SELECT input_revision FROM dynamic_group_evaluations WHERE eval_kind='user_evaluation' AND user_id='alice'`
        )
      ).rows[0].input_revision as string;
      const sourceRevision = (
        source.extensions['core.dynamic_group_evaluations'] ??
        source.rows['core.dynamic_group_evaluations']
      )?.find((row) => row.eval_kind?.[1] === 'user_evaluation' && row.user_id?.[1] === 'alice')
        ?.input_revision?.[1];
      expect(sourceRevision).toBeDefined();
      expect(before).toBe(sourceRevision);
      expect(
        (
          await client.query<Record<string, unknown>>(
            `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgenabled<>'O'`
          )
        ).rows[0].n
      ).toBe(0);
    });
  }
);

run(
  'preserves exact JSONB beyond JavaScript integer precision and detects a one-unit mutation',
  async () => {
    const source = await actualSource('pii');
    await withFamilyDatabase('pii', async (connectionString, client) => {
      const targetId = randomUUID();
      await restoreVerifiedPostgresFamily({
        backup: source.backup,
        family: 'pii',
        tenantId: 'tenant-a',
        targetId,
        connectionString,
      });
      await verifyPostgresFamilyStagingRows({ connectionString, targetId });
      expect(
        (
          await client.query<Record<string, unknown>>(
            `SELECT (custom_attributes_json::jsonb)->>'precise' AS value FROM account_pii_records`
          )
        ).rows[0].value
      ).toBe('9007199254740993');
      await client.query<Record<string, unknown>>(
        `UPDATE account_pii_records SET custom_attributes_json='{"precise":9007199254740992}'`
      );
      await expect(verifyPostgresFamilyStagingRows({ connectionString, targetId })).rejects.toThrow(
        'aws_postgres_restore_invalid'
      );
    });
  }
);

run('replaces only attested fresh reference seeds for the actual default tenant', async () => {
  const source = await actualSource('core', 'default');
  await withFamilyDatabase('core', async (connectionString) => {
    const targetId = randomUUID();
    const receipt = await restoreVerifiedPostgresFamily({
      backup: source.backup,
      family: 'core',
      tenantId: 'default',
      targetId,
      connectionString,
    });
    expect(receipt.tenantId).toBe('default');
    expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(receipt);
  });
});

run('rolls back imported rows and suspended triggers on a missing group parent', async () => {
  const source = await actualSource('core');
  const groups = source.extensions['core.groups'];
  const child = groups.findIndex((row) => row.id?.[1] === 'a-child');
  expect(child).toBeGreaterThanOrEqual(0);
  groups[child] = { ...groups[child], parent_group_id: t('missing-parent') };
  const input = backup('core', source.rows, source.extensions);
  await withFamilyDatabase('core', async (connectionString, client) => {
    await expect(
      restoreVerifiedPostgresFamily({
        backup: input,
        family: 'core',
        tenantId: 'tenant-a',
        targetId: randomUUID(),
        connectionString,
      })
    ).rejects.toThrow('aws_postgres_restore_invalid');
    expect(
      (
        await client.query<Record<string, unknown>>(
          `SELECT count(*)::int AS n FROM identity_accounts`
        )
      ).rows[0].n
    ).toBe(0);
    expect(
      (
        await client.query<Record<string, unknown>>(
          `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgenabled<>'O'`
        )
      ).rows[0].n
    ).toBe(0);
    expect(
      (
        await client.query<Record<string, unknown>>(
          `SELECT to_regclass('authrim_aws_import_staging') AS name`
        )
      ).rows[0].name
    ).toBeNull();
  });
});

it.each(['core.statement_consent_guards', 'core.statement_consent_admissions'])(
  'rejects source-only statement consent authority before opening a target: %s',
  async (datasetId) => {
    const source = backup('core', {}, { [datasetId]: [{ tenant_id: t('tenant-a') }] });
    expect(() => assertPostgresBackupProjectionSupported(source, 'core')).toThrow(
      UnsupportedPostgresBackupProjectionError
    );
    const clientFactory = vi.fn((): Client => {
      throw new Error('unexpected_target_open');
    });
    await expect(
      restoreVerifiedPostgresFamily({
        backup: source,
        family: 'core',
        tenantId: 'tenant-a',
        targetId: randomUUID(),
        connectionString: 'unused',
        clientFactory,
      })
    ).rejects.toThrow(UnsupportedPostgresBackupProjectionError);
    expect(clientFactory).not.toHaveBeenCalled();
  }
);

it('rejects unsupported nonempty profiles before opening a target and exposes names/counts only', async () => {
  const source = backup(
    'core',
    {},
    {
      'core.totp_secrets': [{ secret: t('sensitive-do-not-print') }],
      'core.webauthn_challenges': [],
    }
  );
  expect(() => assertPostgresBackupProjectionSupported(source, 'core')).toThrow(
    UnsupportedPostgresBackupProjectionError
  );
  try {
    assertPostgresBackupProjectionSupported(source, 'core');
  } catch (error) {
    expect(error).toMatchObject({
      code: 'aws_postgres_restore_unsupported_datasets',
      datasets: [{ datasetId: 'core.totp_secrets', rowCount: 1 }],
    });
    expect(JSON.stringify(error)).not.toContain('sensitive-do-not-print');
  }
  const clientFactory = vi.fn();
  await expect(
    restoreVerifiedPostgresFamily({
      backup: source,
      family: 'core',
      tenantId: 'tenant-a',
      targetId: randomUUID(),
      connectionString: 'unused',
      clientFactory,
    })
  ).rejects.toThrow(UnsupportedPostgresBackupProjectionError);
  expect(clientFactory).not.toHaveBeenCalled();
});

run(
  'verifies cold-start after a real login and rejects projection rollback, deletion and unrelated appends',
  async () => {
    const [coreSource, piiSource] = await Promise.all([actualSource('core'), actualSource('pii')]);
    const combined: VerifiedTenantBackupV2 = {
      ...coreSource.backup,
      manifest: {
        ...coreSource.backup.manifest,
        datasets: [...coreSource.backup.manifest.datasets, ...piiSource.backup.manifest.datasets],
      },
      dataset(id) {
        return (id.startsWith('core.') ? coreSource.backup : piiSource.backup).dataset(id);
      },
    };
    await withFamilyDatabase('core', async (coreUrl, core) =>
      withFamilyDatabase('pii', async (piiUrl) => {
        const coreTargetId = randomUUID();
        const piiTargetId = randomUUID();
        await restoreVerifiedPostgresFamily({
          backup: combined,
          family: 'core',
          tenantId: 'tenant-a',
          targetId: coreTargetId,
          connectionString: coreUrl,
        });
        await restoreVerifiedPostgresFamily({
          backup: combined,
          family: 'pii',
          tenantId: 'tenant-a',
          targetId: piiTargetId,
          connectionString: piiUrl,
        });
        const stateDb = new Pool({ connectionString: coreUrl });
        try {
          const verify = () =>
            verifyActivatedDatabaseRows({
              backup: combined,
              core: { connectionString: coreUrl, targetId: coreTargetId },
              pii: { connectionString: piiUrl, targetId: piiTargetId },
              stateDb,
              readPasskeyCounters: async () => [
                { user_id: 'alice', credential_id: 'passkey-a', counter: '5' },
              ],
              activatedAtMs: now,
            });
          await verify();
          await core.query(
            `UPDATE identity_accounts SET metadata_json='{"last_login_at":1780000001000}',updated_at=1780000001000 WHERE id='account:alice'`
          );
          await core.query(
            `UPDATE dynamic_group_evaluations SET input_revision=input_revision+1,updated_at=1780000001000
              WHERE tenant_id='tenant-a' AND eval_kind='user_evaluation' AND eval_key='alice'`
          );
          await core.query(
            `INSERT INTO core_event_outbox
               (id,tenant_id,outbox_kind,topic,event_type,subject_type,subject_id,status,attempt_count,next_attempt_at,payload_json,created_at,updated_at)
             VALUES ($1,'tenant-a','account_webhook','account.webhook','account.updated','user','alice','pending',0,0,$2,1780000001000,1780000001000)`,
            [
              `evt_${'1'.repeat(32)}`,
              JSON.stringify({
                event_type: 'account.updated',
                registration_state: 'registered',
                previous_registration_state: null,
                changed_field: 'account',
                occurred_at: 1780000001000,
              }),
            ]
          );
          await verify();
          const verifyProjection = async () => {
            const accounts = (
              await core.query<Record<string, unknown>>('SELECT * FROM identity_accounts')
            ).rows;
            return verifyActivatedLoginProjections({
              backup: combined,
              core,
              accounts: new Map(accounts.map((row) => [String(row.id), row])),
              activatedAtMs: now,
            });
          };
          for (const sql of [
            `UPDATE dynamic_group_evaluations SET input_revision=input_revision-1 WHERE eval_kind='user_evaluation' AND user_id='alice'`,
            `UPDATE dynamic_group_evaluations SET input_revision=input_revision-2 WHERE eval_kind='user_evaluation' AND user_id='alice'`,
            `DELETE FROM core_event_outbox WHERE id='created-a'`,
            `UPDATE core_event_outbox SET attempt_count=1 WHERE id='created-a'`,
            `UPDATE core_event_outbox SET event_type='account.deleted' WHERE event_type='account.updated'`,
            `UPDATE core_event_outbox SET payload_json='{"event_type":"account.updated","registration_state":"registered","previous_registration_state":null,"changed_field":"account","occurred_at":1}' WHERE event_type='account.updated'`,
          ]) {
            await core.query('BEGIN');
            try {
              await core.query(sql);
              await expect(verifyProjection()).rejects.toThrow('aws_live_database_invalid');
            } finally {
              await core.query('ROLLBACK');
            }
          }
          await verify();
        } finally {
          await stateDb.end();
        }
      })
    );
  }
);

run(
  'checks every optional contract against both canonical SQL schemas and keeps native constraints active',
  async () => {
    for (const family of ['core', 'pii'] as const)
      await withFamilyDatabase(family, async (_url, client) => {
        for (const spec of POSTGRES_RESTORE_EXTENSION_CONTRACTS.filter(
          (item) => item.family === family
        )) {
          const columns = (
            await client.query<{ column_name: string; data_type: string }>(
              `SELECT column_name,data_type FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
              [spec.table]
            )
          ).rows;
          expect(columns.map((row) => row.column_name).sort(), spec.datasetId).toEqual(
            [...spec.columns].sort()
          );
          expect(
            columns
              .filter((row) => ['integer', 'bigint', 'boolean'].includes(row.data_type))
              .map((row) => row.column_name)
              .sort(),
            spec.datasetId
          ).toEqual([...spec.sqliteIntegerColumns].sort());
          expect(
            columns
              .filter((row) => row.data_type === 'boolean')
              .map((row) => row.column_name)
              .sort(),
            spec.datasetId
          ).toEqual([...spec.postgresBooleanColumns].sort());
          expect(
            columns
              .filter((row) => row.data_type === 'jsonb')
              .map((row) => row.column_name)
              .sort(),
            spec.datasetId
          ).toEqual([...spec.postgresJsonbColumns].sort());
          const primary = (
            await client.query<{ column_name: string }>(
              `SELECT a.attname AS column_name FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,pos) ON true JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attnum WHERE i.indisprimary AND c.relname=$1 ORDER BY k.pos`,
              [spec.table]
            )
          ).rows;
          expect(
            primary.map((row) => row.column_name),
            spec.datasetId
          ).toEqual(spec.primaryKey);
        }
      });
  }
);

run(
  'rejects cross-tenant optional rows and contradictory active-hold projection without leaving data',
  async () => {
    for (const variant of ['tenant', 'hold'] as const) {
      const source = await actualSource('core');
      if (variant === 'tenant')
        source.extensions['core.identity_onboarding_operations'][0] = {
          ...source.extensions['core.identity_onboarding_operations'][0],
          tenant_id: t('tenant-b'),
        };
      else
        source.rows['core.identity_accounts'][0] = {
          ...source.rows['core.identity_accounts'][0],
          legal_hold_state: t('inactive'),
          legal_hold_active: i(0),
          active_legal_hold_id: ['null', null],
        };
      await withFamilyDatabase('core', async (connectionString, client) => {
        await expect(
          restoreVerifiedPostgresFamily({
            backup: backup('core', source.rows, source.extensions),
            family: 'core',
            tenantId: 'tenant-a',
            targetId: randomUUID(),
            connectionString,
          })
        ).rejects.toThrow('aws_postgres_restore_invalid');
        expect(
          (
            await client.query<Record<string, unknown>>(
              'SELECT count(*)::int AS n FROM identity_accounts'
            )
          ).rows[0].n
        ).toBe(0);
        expect(
          (
            await client.query<Record<string, unknown>>(
              `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgenabled<>'O'`
            )
          ).rows[0].n
        ).toBe(0);
      });
    }
  }
);

run(
  'refuses modified reference seeds and never replaces existing default-tenant business data',
  async () => {
    const source = await actualSource('core', 'default');
    await withFamilyDatabase('core', async (connectionString, client) => {
      await client.query(
        `UPDATE screens SET display_name='modified' WHERE id='screen-login-default'`
      );
      await expect(
        restoreVerifiedPostgresFamily({
          backup: source.backup,
          family: 'core',
          tenantId: 'default',
          targetId: randomUUID(),
          connectionString,
        })
      ).rejects.toThrow('aws_postgres_restore_seed_invalid');
      expect(
        (
          await client.query<{ name: string }>(
            `SELECT display_name AS name FROM screens WHERE id='screen-login-default'`
          )
        ).rows[0].name
      ).toBe('modified');
      expect(
        (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM identity_accounts'))
          .rows[0].n
      ).toBe(0);
    });
  }
);

run('retains foreign-key enforcement for account-scoped records', async () => {
  const source = await actualSource('core');
  source.rows['core.contact_points'][0] = {
    ...source.rows['core.contact_points'][0],
    account_id: t('missing-account'),
  };
  await withFamilyDatabase('core', async (connectionString, client) => {
    await expect(
      restoreVerifiedPostgresFamily({
        backup: backup('core', source.rows, source.extensions),
        family: 'core',
        tenantId: 'tenant-a',
        targetId: randomUUID(),
        connectionString,
      })
    ).rejects.toMatchObject({ code: '23503' });
    expect(
      (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM identity_accounts'))
        .rows[0].n
    ).toBe(0);
    expect(
      (
        await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgenabled<>'O'`
        )
      ).rows[0].n
    ).toBe(0);
  });
});

it.each([
  'core.attribute_verifications',
  'core.user_verified_attributes',
  'core.oauth_client_consents',
])('reports incompatible nonempty dataset %s instead of guessing a conversion', (datasetId) => {
  const source = backup('core', {}, { [datasetId]: [{ id: t('record-a') }] });
  expect(() => assertPostgresBackupProjectionSupported(source, 'core')).toThrow(
    UnsupportedPostgresBackupProjectionError
  );
});

run(
  'preserves verbatim JSON text including duplicate keys without JSONB re-serialization',
  async () => {
    const source = await actualSource('pii');
    const duplicateJson = '{"role":"user","role":"admin"}';
    source.rows['pii.account_pii_records'][0] = {
      ...source.rows['pii.account_pii_records'][0],
      custom_attributes_json: t(duplicateJson),
    };
    await withFamilyDatabase('pii', async (connectionString, client) => {
      const targetId = randomUUID();
      const receipt = await restoreVerifiedPostgresFamily({
        backup: backup('pii', source.rows, source.extensions),
        family: 'pii',
        tenantId: 'tenant-a',
        targetId,
        connectionString,
      });
      expect(receipt.status).toBe('committed_staging');
      expect(await verifyPostgresFamilyStagingRows({ connectionString, targetId })).toEqual(
        receipt
      );
      expect(
        (
          await client.query<{ custom_attributes_json: string }>(
            "SELECT custom_attributes_json FROM account_pii_records WHERE user_id='alice'"
          )
        ).rows[0].custom_attributes_json
      ).toBe(duplicateJson);
    });
  }
);
