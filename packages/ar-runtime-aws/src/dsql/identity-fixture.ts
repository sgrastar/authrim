/** Encrypted synthetic identity rows for DSQL evaluation; never a login-ready backup. */
import type { PortableSqliteRow } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-dataset-inspector';
import { POSTGRES_RESTORE_TABLE_CONTRACTS } from '../import/postgres-restore-table-contract';
import { createDsqlSubsetFixture, type DsqlSubsetFixture } from './subset-fixture';
export type DsqlIdentityFixture = DsqlSubsetFixture;
const TENANT = 'dsql-synthetic-identity';
const SUBSET = ['core.identity_accounts', 'pii.account_pii_records', 'core.passkeys'] as const;

function invalid(): never {
  throw new Error('dsql_identity_fixture_invalid');
}

function syntheticRow(datasetId: string, index: number, now: number): PortableSqliteRow {
  const spec = POSTGRES_RESTORE_TABLE_CONTRACTS.find((entry) => entry.datasetId === datasetId);
  if (!spec) return invalid();
  const suffix = index.toString().padStart(6, '0');
  const userId = `synthetic-user-${suffix}`;
  const fields: Record<string, string | number | null> = {
    id: userId,
    tenant_id: TENANT,
    created_at: now,
    updated_at: now,
  };
  if (datasetId === 'core.identity_accounts') {
    Object.assign(fields, {
      id: `account:${userId}`,
      account_type: 'user',
      lifecycle_state: 'active',
      user_id: userId,
      primary_subject_id: `subject:${userId}`,
      display_label: `合成ユーザー ${suffix}`,
      metadata_json: '{}',
      directory_publication_state: 'active',
      account_route_generation: 1,
      registration_state: 'registered',
      email_verified: 0,
      phone_number_verified: 0,
      legal_hold_active: 0,
      legal_hold_state: 'inactive',
      legal_hold_generation: 0,
      pii_field_keys_json: '[]',
      custom_fields_json: '{}',
      support_context_version: 0,
      launcher_favorites_json: '[]',
      version: 1,
    });
  } else if (datasetId === 'pii.account_pii_records') {
    Object.assign(fields, {
      account_id: `account:${userId}`,
      user_id: userId,
      subject_id: `subject:${userId}`,
      lifecycle_state: 'active',
      email: `${userId}@identity.example.test`,
      claims_json: '{}',
      // Preserve source JSON number lexemes; JSON.stringify cannot represent this integer.
      custom_attributes_json:
        index === 0
          ? '{"purpose":"DSQL適合試験","ordinal":0,"preciseInteger":9007199254740993,"fraction":0.125,"exponent":1e-3}'
          : JSON.stringify({ purpose: 'DSQL適合試験', ordinal: index }),
      version: 1,
    });
  } else if (datasetId === 'core.passkeys') {
    Object.assign(fields, {
      id: `synthetic-passkey-${suffix}`,
      user_id: userId,
      credential_id: `synthetic-credential-${suffix}`,
      // Deliberately not a usable WebAuthn credential. This fixture tests storage, not login.
      public_key: 'synthetic-public-key-not-valid-for-authentication',
      counter: index === 0 ? '9007199254740993' : String(index),
      transports: '["internal"]',
      device_name: 'Synthetic storage probe',
      rp_id: 'identity.example.test',
    });
  } else {
    return invalid();
  }
  return Object.fromEntries(
    spec.columns.map((column) => {
      const value = fields[column] ?? null;
      return [
        column,
        value === null
          ? ['null', null]
          : [spec.sqliteIntegerColumns.includes(column) ? 'integer' : 'text', String(value)],
      ];
    })
  );
}

/** Generates and then verifies AUTHRIM2 bytes with a separately produced in-memory receipt. */
export async function createDsqlIdentityFixture(
  options: { userCount?: number } = {}
): Promise<DsqlIdentityFixture> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid();
  const userCount = options.userCount ?? 201;
  if (
    !Number.isSafeInteger(userCount) ||
    userCount < 1 ||
    userCount > 2000 ||
    Object.keys(options).some((key) => key !== 'userCount')
  )
    invalid();
  return createDsqlSubsetFixture({
    kind: 'identity',
    tenantId: TENANT,
    issuer: 'https://identity.example.test',
    expectedRows: Object.fromEntries(SUBSET.map((id) => [id, userCount])),
    row: syntheticRow,
  });
}
