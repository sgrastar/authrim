import { initializeDsqlEvaluationSchema } from './schema-evaluator';
import { createHash } from 'node:crypto';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import { POSTGRES_RESTORE_TABLE_CONTRACTS } from '../import/postgres-restore-table-contract';

export type DsqlIdentityTableName = 'identity_accounts' | 'account_pii_records' | 'passkeys';
export type DsqlIdentitySchemaDatabase = Pick<DatabaseAdapter, 'execute' | 'queryOne'>;

/** This namespace is for synthetic capability evaluation, never a serving database. */
export function assertDsqlIdentitySchemaName(schema: string): void {
  if (!/^authrim_dsql_identity_[a-f0-9]{32}$/u.test(schema)) {
    throw new Error('dsql_identity_schema_invalid');
  }
}

export function dsqlIdentityTableName(schema: string, table: DsqlIdentityTableName): string {
  assertDsqlIdentitySchemaName(schema);
  if (!['identity_accounts', 'account_pii_records', 'passkeys'].includes(table)) {
    throw new Error('dsql_identity_table_invalid');
  }
  return `"${schema}"."${table}"`;
}

// These definitions preserve the PostgreSQL baseline's columns and constraints.
// They are intentionally explicit: source migrations are neither executed nor rewritten.
// Core and PII share this disposable namespace only for capability evaluation;
// this is not the production isolation topology or a new migration stream.
const TABLE_DEFINITIONS: Readonly<Record<DsqlIdentityTableName, string>> = {
  identity_accounts: `id text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    account_type text NOT NULL,
    lifecycle_state text DEFAULT 'active'::text NOT NULL,
    user_id text,
    primary_subject_id text,
    display_label text,
    metadata_json text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    deleted_at bigint,
    registration_state text DEFAULT 'registered'::text NOT NULL,
    directory_publication_state text DEFAULT 'pending'::text NOT NULL,
    account_route_generation bigint,
    password_hash text,
    external_id text COLLATE "C",
    email_verified bigint DEFAULT 0 NOT NULL,
    phone_number_verified bigint DEFAULT 0 NOT NULL,
    legal_hold_active bigint DEFAULT 0 NOT NULL,
    active_legal_hold_id text COLLATE "C",
    legal_hold_state text COLLATE "C" DEFAULT 'inactive'::text NOT NULL,
    legal_hold_generation bigint DEFAULT 0 NOT NULL,
    pii_field_keys_json text DEFAULT '[]'::text NOT NULL,
    custom_fields_json text DEFAULT '{}'::text NOT NULL,
    registration_pending_flow text,
    registration_pending_created_at bigint,
    registration_pending_expires_at bigint,
    agent_config_json text,
    support_context_json text,
    support_context_version bigint DEFAULT 0 NOT NULL,
    support_context_created_by text COLLATE "C",
    support_context_updated_by text COLLATE "C",
    support_context_created_at bigint,
    support_context_updated_at bigint,
    launcher_favorites_json text DEFAULT '[]'::text NOT NULL,
    last_login_at bigint,
    suspended_at bigint,
    suspended_until bigint,
    locked_at bigint,
    locked_until bigint,
    version bigint DEFAULT 1 NOT NULL,
    CONSTRAINT identity_accounts_account_route_generation_check CHECK ((account_route_generation >= 1)),
    CONSTRAINT identity_accounts_directory_publication_state_check CHECK ((directory_publication_state = ANY (ARRAY['pending'::text, 'active_pending_directory'::text, 'active'::text, 'disabled'::text]))),
    CONSTRAINT identity_accounts_registration_state_check CHECK ((registration_state = ANY (ARRAY['guest'::text, 'registered'::text]))),
    CONSTRAINT identity_accounts_email_verified_check CHECK ((email_verified = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT identity_accounts_phone_number_verified_check CHECK ((phone_number_verified = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT identity_accounts_legal_hold_active_check CHECK ((legal_hold_active = ANY (ARRAY[(0)::bigint, (1)::bigint]))),
    CONSTRAINT identity_accounts_legal_hold_state_check CHECK ((legal_hold_state = ANY (ARRAY['active'::text, 'inactive'::text]))),
    CONSTRAINT identity_accounts_legal_hold_generation_check CHECK ((legal_hold_generation >= 0)),
    CONSTRAINT identity_accounts_pii_field_keys_json_check CHECK ((jsonb_typeof((pii_field_keys_json)::jsonb) = 'array'::text)),
    CONSTRAINT identity_accounts_custom_fields_json_check CHECK ((jsonb_typeof((custom_fields_json)::jsonb) = 'object'::text)),
    CONSTRAINT identity_accounts_registration_pending_flow_check CHECK (((registration_pending_flow IS NULL) OR (registration_pending_flow = ANY (ARRAY['email_code'::text, 'passkey'::text])))),
    CONSTRAINT identity_accounts_support_context_version_check CHECK ((support_context_version >= 0)),
    CONSTRAINT identity_accounts_launcher_favorites_json_check CHECK ((jsonb_typeof((launcher_favorites_json)::jsonb) = 'array'::text)),
    CONSTRAINT identity_accounts_version_check CHECK ((version >= 1)),
    CONSTRAINT identity_accounts_pkey PRIMARY KEY (id)`,
  account_pii_records: `tenant_id TEXT COLLATE "C" NOT NULL,
    account_id TEXT COLLATE "C" NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL,
    subject_id TEXT COLLATE "C" NOT NULL,
    lifecycle_state TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (lifecycle_state IN ('active', 'erasing', 'deleted')),
    email TEXT,
    phone_number TEXT,
    preferred_username TEXT,
    display_name TEXT,
    claims_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(claims_json::jsonb) = 'object'),
    custom_attributes_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(custom_attributes_json::jsonb) = 'object'),
    webhook_snapshot_json TEXT CHECK (webhook_snapshot_json IS NULL OR jsonb_typeof(webhook_snapshot_json::jsonb) = 'object'),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, account_id),
    CHECK (length(trim(account_id)) > 0 AND length(trim(user_id)) > 0),
    UNIQUE (tenant_id, user_id)`,
  passkeys: `id text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    user_id text NOT NULL,
    credential_id text NOT NULL,
    public_key text NOT NULL,
    counter bigint DEFAULT 0 NOT NULL,
    transports text,
    device_name text,
    aaguid text,
    created_at bigint NOT NULL,
    last_used_at bigint,
    rp_id text,
    CONSTRAINT passkeys_pkey PRIMARY KEY (id),
    CONSTRAINT passkeys_unique_credential UNIQUE (tenant_id, credential_id)`,
};

const INDEX_DEFINITIONS: readonly {
  name: string;
  table: DsqlIdentityTableName;
  unique: boolean;
  definition: string;
}[] = [
  {
    name: 'idx_identity_accounts_user',
    table: 'identity_accounts',
    unique: false,
    definition: '(tenant_id, user_id)',
  },
  {
    name: 'idx_identity_accounts_primary_subject',
    table: 'identity_accounts',
    unique: false,
    definition: '(tenant_id, primary_subject_id, account_type)',
  },
  {
    name: 'idx_identity_accounts_registration_state',
    table: 'identity_accounts',
    unique: false,
    definition: '(tenant_id, registration_state)',
  },
  {
    name: 'idx_identity_accounts_tenant_state',
    table: 'identity_accounts',
    unique: false,
    definition: '(tenant_id, account_type, lifecycle_state)',
  },
  {
    name: 'idx_identity_accounts_external',
    table: 'identity_accounts',
    unique: false,
    definition: '(tenant_id, external_id) WHERE (external_id IS NOT NULL)',
  },
  {
    name: 'idx_identity_accounts_registration_pending',
    table: 'identity_accounts',
    unique: false,
    definition:
      '(tenant_id, registration_pending_created_at, registration_pending_expires_at, user_id) WHERE (registration_pending_expires_at IS NOT NULL)',
  },
  {
    name: 'idx_account_pii_records_subject',
    table: 'account_pii_records',
    unique: false,
    definition: '(tenant_id, subject_id)',
  },
  {
    name: 'idx_account_pii_records_email',
    table: 'account_pii_records',
    unique: false,
    definition: '(tenant_id, email) WHERE email IS NOT NULL',
  },
  {
    name: 'idx_account_pii_records_username',
    table: 'account_pii_records',
    unique: false,
    definition: '(tenant_id, preferred_username) WHERE preferred_username IS NOT NULL',
  },
  {
    name: 'idx_account_pii_records_webhook_snapshots',
    table: 'account_pii_records',
    unique: false,
    definition: '(tenant_id, user_id) WHERE webhook_snapshot_json IS NOT NULL',
  },
  {
    name: 'idx_account_pii_records_reindex',
    table: 'account_pii_records',
    unique: false,
    definition: "(created_at, account_id) WHERE email IS NOT NULL AND lifecycle_state = 'active'",
  },
  {
    name: 'idx_account_pii_records_tenant_reindex',
    table: 'account_pii_records',
    unique: false,
    definition:
      "(tenant_id, created_at, account_id) WHERE email IS NOT NULL AND lifecycle_state = 'active'",
  },
  {
    name: 'idx_guest_erasure_passkeys_page',
    table: 'passkeys',
    unique: false,
    definition: '(tenant_id, user_id, id)',
  },
  {
    name: 'idx_passkeys_credential',
    table: 'passkeys',
    unique: false,
    definition: '(tenant_id, credential_id)',
  },
  {
    name: 'idx_passkeys_routing_authority',
    table: 'passkeys',
    unique: false,
    definition: '(tenant_id, created_at, id) WHERE (rp_id IS NOT NULL)',
  },
  {
    name: 'idx_passkeys_user',
    table: 'passkeys',
    unique: false,
    definition: '(tenant_id, user_id)',
  },
];

export function createDsqlIdentitySchemaPlan(schema: string) {
  assertDsqlIdentitySchemaName(schema);
  const names = Object.keys(TABLE_DEFINITIONS) as DsqlIdentityTableName[];
  const contracts = names.map((name) => {
    const contract = POSTGRES_RESTORE_TABLE_CONTRACTS.find((item) => item.table === name);
    if (!contract) throw new Error('dsql_identity_contract_missing');
    return contract;
  });
  return {
    formatVersion: 1 as const,
    scope: 'identity-staging-experiment' as const,
    fullRuntimeReady: false as const,
    schema,
    sourceContractFingerprint: createHash('sha256')
      .update(JSON.stringify({ contracts, tables: TABLE_DEFINITIONS, indexes: INDEX_DEFINITIONS }))
      .digest('hex'),
    tables: names.map((name, index) => ({
      name,
      datasetId: contracts[index].datasetId,
      columns: [...contracts[index].columns],
      sql: `CREATE TABLE ${dsqlIdentityTableName(schema, name)} (${TABLE_DEFINITIONS[name]})`,
    })),
    indexes: INDEX_DEFINITIONS.map((index) => ({
      name: index.name,
      table: index.table,
      unique: index.unique,
      sql: `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ASYNC "${index.name}" ON ${dsqlIdentityTableName(schema, index.table)} ${index.definition}`,
    })),
  };
}

export type DsqlIdentitySchemaPlan = ReturnType<typeof createDsqlIdentitySchemaPlan>;
export type DsqlIdentitySchemaProgress = {
  kind: 'schema' | 'table' | 'index';
  name: string;
  status: 'attempted' | 'created' | 'ready';
  jobId?: string;
};

export interface DsqlIdentitySchemaOptions {
  /** Bounded per index; every poll is a fresh autocommit read. */
  maxIndexPolls?: number;
  pollIntervalMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Record confirmed and ambiguous ownership before caller-managed cleanup. */
  onProgress?: (progress: DsqlIdentitySchemaProgress) => void;
}

/**
 * The caller must pass an autocommit adapter, never an active transaction.
 * CREATE never uses IF NOT EXISTS: an occupied namespace is not ours to reuse.
 * No data, serving pointers, source migrations, or cleanup are changed here.
 *
 * AWS syntax and actual async status contracts:
 * https://docs.aws.amazon.com/aurora-dsql/latest/userguide/create-table-syntax-support.html
 * https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-create-index-async.html
 */
export async function initializeDsqlIdentitySchema(
  db: DsqlIdentitySchemaDatabase,
  schema: string,
  options: DsqlIdentitySchemaOptions = {}
): Promise<DsqlIdentitySchemaPlan> {
  const plan = createDsqlIdentitySchemaPlan(schema);
  return initializeDsqlEvaluationSchema(db, plan, options, 'dsql_identity');
}
