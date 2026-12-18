import { readFile } from 'node:fs/promises';
import type { PostgresQueryClient } from '../storage/postgres-transient-state';

/** AWS-only DDL applied when the selected schema has no AWS runtime objects yet. */
export const AWS_RUNTIME_SCHEMA_FILES = [
  'account-auth-schema.sql',
  'schema.sql',
  'rate-limit-schema.sql',
  'replay-guard-schema.sql',
  'audit-schema.sql',
  'persistent-nameid-schema.sql',
  'authorization-code-schema.sql',
  'restore-activation-schema.sql',
  'token-revocation-schema.sql',
  'session-client-schema.sql',
  'refresh-family-schema.sql',
] as const;

/**
 * Every AWS runtime table and the columns the runtime cannot work without: the readiness check
 * refuses a schema missing any of them, and the bootstrap refuses a schema that already has one of
 * the tables. One list, so a table added to the schema files is checked once it is added here.
 */
export const AWS_RUNTIME_SCHEMA_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  authrim_aws_account_auth_state: ['tenant_id', 'user_id', 'lifecycle', 'revoked_after_ms'],
  authrim_aws_passkey_counters: ['tenant_id', 'user_id', 'credential_id', 'counter'],
  authrim_aws_transient_state: ['tenant_id', 'kind', 'id', 'expires_at_ms'],
  authrim_aws_rate_limit_counters: ['scope_kind', 'scope_id', 'key_hash', 'request_count'],
  authrim_aws_replay_jtis: ['tenant_id', 'key_hash', 'expires_at_ms'],
  authrim_aws_audit_events: ['tenant_id', 'id', 'payload'],
  authrim_aws_saml_persistent_nameids: ['tenant_id', 'registry_key', 'value_json'],
  authrim_aws_authorization_codes: [
    'tenant_id',
    'code_sha256',
    'expires_at_ms',
    'grant_state',
    'redemption_id',
    'obligations',
    'next_attempt_at_ms',
    'delete_after_ms',
    'revision',
    'last_write_id',
  ],
  authrim_aws_authorization_code_admissions: [
    'tenant_id',
    'user_id',
    'document',
    'latest_expires_at_ms',
    'revision',
  ],
  authrim_aws_restore_activations: ['tenant_id', 'restore_id', 'status', 'evidence_sha256'],
  authrim_aws_revoked_tokens: ['tenant_id', 'jti', 'revoked_at_ms', 'expires_at_ms'],
  authrim_aws_session_clients: [
    'tenant_id',
    'session_id',
    'client_id',
    'record_id',
    'oidc_sid',
    'expires_at_ms',
  ],
  authrim_aws_refresh_families: [
    'tenant_id',
    'family_id',
    'client_id',
    'user_id',
    'version',
    'last_jti',
    'expires_at_ms',
    'created_at_ms',
    'revocation_bound_at_ms',
    'bound_source',
    'session_id',
    'sid',
    'revoked_at_ms',
    'delete_after_ms',
    'revision',
    'last_write_id',
  ],
};

const TABLES = Object.keys(AWS_RUNTIME_SCHEMA_REQUIRED_COLUMNS);

/** A database function an earlier schema installed; its presence means that older schema. */
const LEGACY_FUNCTIONS = ['authrim_aws_store_authorization_code'] as const;

type SchemaFile = (typeof AWS_RUNTIME_SCHEMA_FILES)[number];
const SCHEMA_NOT_EMPTY = 'aws_runtime_schema_not_empty';
const FUNCTION_MARKER = '#function';
const KIND_CHECK_MARKER = '#kind_check';
declare const AUTHRIM_AWS_BUNDLED: boolean;

async function readSchemaFile(file: SchemaFile): Promise<string> {
  const folder =
    typeof AUTHRIM_AWS_BUNDLED !== 'undefined' && AUTHRIM_AWS_BUNDLED
      ? './storage/'
      : '../storage/';
  return readFile(new URL(`${folder}${file}`, import.meta.url), 'utf8');
}

/**
 * Offline bootstrap for the experimental AWS state tables only. The selected schema may
 * contain Core/PII tables, but must not already contain AWS runtime tables or functions.
 * Apply Core/PII migrations and import tenant data through their separate tooling.
 * All statements run in one PostgreSQL simple query (one implicit transaction), so a failure
 * rolls back DDL without leaving the connection in an aborted BEGIN. The emptiness check is the
 * first statement of that transaction: a plain catalogue SELECT whose cast fails, aborting the
 * whole query, when an AWS table or function already exists.
 */
export async function bootstrapFreshAwsRuntimeSchema(
  db: PostgresQueryClient,
  loadSql: (file: SchemaFile) => Promise<string> = readSchemaFile
): Promise<void> {
  const sources = await Promise.all(AWS_RUNTIME_SCHEMA_FILES.map((file) => loadSql(file)));
  if (sources.some((sql) => !sql.trim())) throw new Error('aws_runtime_schema_source_empty');
  const tableNames = TABLES.map((table) => `'${table}'`).join(', ');
  const functionNames = LEGACY_FUNCTIONS.map((name) => `'${name}'`).join(', ');
  // The cast's input depends on the catalogue, so it is evaluated per execution, not folded.
  const preflight = `
    SELECT CAST(CASE WHEN EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname IN (${tableNames})
      ) OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = current_schema()
          AND p.proname IN (${functionNames})
      ) THEN '${SCHEMA_NOT_EMPTY}' ELSE '0' END AS integer) AS aws_runtime_schema_empty;`;
  try {
    await db.query(`${preflight}\n${sources.join('\n')}`, []);
  } catch (error) {
    if (error instanceof Error && error.message.includes(SCHEMA_NOT_EMPTY)) {
      throw new Error(SCHEMA_NOT_EMPTY);
    }
    throw error;
  }
}

/**
 * Every transient-state kind the runtime writes. An older state database was created with a
 * `kind` CHECK listing fewer, and refuses the newer kinds at the first write (the OIDC `sid`
 * alias at the first sign-in), so readiness refuses it instead.
 */
export const AWS_TRANSIENT_STATE_KINDS = [
  'session',
  'challenge',
  'saml_request',
  'kv',
  'oidc_sid_alias',
] as const;

/** Check the installed AWS state shape before the Lambda runtime accepts requests. */
export async function assertAwsRuntimeSchemaReady(db: PostgresQueryClient): Promise<void> {
  // One query: the columns, a marker row per leftover function of an older schema, and the
  // definition of each CHECK on the transient-state `kind` column alone.
  const result = await db.query<{ table_name: string; column_name: string }>(
    `SELECT table_name::text AS table_name, column_name::text AS column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = ANY($1::text[])
     UNION ALL
     SELECT '${FUNCTION_MARKER}', p.proname::text
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = current_schema()
        AND p.proname = ANY($2::text[])
     UNION ALL
     SELECT '${KIND_CHECK_MARKER}', pg_catalog.pg_get_constraintdef(c.oid)
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attname = 'kind'
      WHERE n.nspname = current_schema()
        AND t.relname = 'authrim_aws_transient_state'
        AND c.contype = 'c'
        AND c.conkey = ARRAY[a.attnum]`,
    [TABLES, LEGACY_FUNCTIONS]
  );
  if (result.rows.some((row) => row.table_name === FUNCTION_MARKER)) {
    throw new Error('aws_runtime_schema_legacy_function');
  }
  for (const row of result.rows) {
    if (row.table_name !== KIND_CHECK_MARKER) continue;
    for (const kind of AWS_TRANSIENT_STATE_KINDS)
      if (!row.column_name.includes(`'${kind}'`)) throw new Error('aws_runtime_schema_incomplete');
  }
  const columns = new Set(result.rows.map((row) => `${row.table_name}.${row.column_name}`));
  for (const [table, required] of Object.entries(AWS_RUNTIME_SCHEMA_REQUIRED_COLUMNS)) {
    for (const column of required) {
      if (!columns.has(`${table}.${column}`)) throw new Error('aws_runtime_schema_incomplete');
    }
  }
}
