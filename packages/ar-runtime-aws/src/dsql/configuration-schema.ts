import { createHash } from 'node:crypto';
import { POSTGRES_RESTORE_TABLE_CONTRACTS } from '../import/postgres-restore-table-contract';
import type { DsqlIdentitySchemaDatabase, DsqlIdentitySchemaOptions } from './identity-schema';
import { initializeDsqlEvaluationSchema } from './schema-evaluator';

export type DsqlConfigurationTableName =
  | 'external_identity_providers'
  | 'flows'
  | 'flow_versions'
  | 'flow_assignments';
export function assertDsqlConfigurationSchemaName(schema: string): void {
  if (!/^authrim_dsql_configuration_[a-f0-9]{32}$/u.test(schema))
    throw new Error('dsql_configuration_schema_invalid');
}
export function dsqlConfigurationTableName(
  schema: string,
  name: DsqlConfigurationTableName
): string {
  assertDsqlConfigurationSchemaName(schema);
  if (!['external_identity_providers', 'flows', 'flow_versions', 'flow_assignments'].includes(name))
    throw new Error('dsql_configuration_table_invalid');
  return `"${schema}"."${name}"`;
}

// Explicit, reviewed snapshot of the existing PostgreSQL configuration contract.
// Neither migrations nor PostgreSQL's serving path are rewritten. Unsupported native
// DSQL constraints must fail initialization; they must never be stripped to pass a probe.
function tableDefinitions(schema: string): Record<DsqlConfigurationTableName, string> {
  return {
    external_identity_providers: `id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  slug TEXT COLLATE "C",
  protocol TEXT COLLATE "C" NOT NULL DEFAULT 'oidc' CHECK (protocol IN ('oidc', 'oauth2', 'saml_idp', 'saml_sp')),
  provider_type TEXT COLLATE "C" NOT NULL,
  enabled BIGINT NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority BIGINT NOT NULL DEFAULT 0,
  entity_id TEXT COLLATE "C",
  issuer TEXT,
  client_id TEXT COLLATE "C",
  client_secret_encrypted TEXT,
  authorization_endpoint TEXT,
  token_endpoint TEXT,
  userinfo_endpoint TEXT,
  jwks_uri TEXT,
  scopes TEXT DEFAULT 'openid email profile',
  token_endpoint_auth_method TEXT COLLATE "C" DEFAULT 'client_secret_post',
  attribute_mapping TEXT DEFAULT '{}',
  auto_link_email BIGINT NOT NULL DEFAULT 1 CHECK (auto_link_email IN (0, 1)),
  jit_provisioning BIGINT NOT NULL DEFAULT 1 CHECK (jit_provisioning IN (0, 1)),
  require_email_verified BIGINT NOT NULL DEFAULT 1 CHECK (require_email_verified IN (0, 1)),
  always_fetch_userinfo BIGINT NOT NULL DEFAULT 0 CHECK (always_fetch_userinfo IN (0, 1)),
  enable_sso BIGINT NOT NULL DEFAULT 1 CHECK (enable_sso IN (0, 1)),
  use_request_object BIGINT NOT NULL DEFAULT 0 CHECK (use_request_object IN (0, 1)),
  request_object_signing_alg TEXT COLLATE "C",
  private_key_jwk_encrypted TEXT,
  public_key_jwk TEXT,
  profile_update_fields TEXT CHECK (profile_update_fields IS NULL OR (jsonb_typeof(profile_update_fields::jsonb) = 'array')),
  provider_quirks TEXT DEFAULT '{}',
  config_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config_json::jsonb) = 'object'),
  trust_policy_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(trust_policy_json::jsonb) = 'object'),
  icon_url TEXT,
  icon_name TEXT,
  button_color TEXT,
  button_color_dark TEXT,
  button_text TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL`,
    flows: `id text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    client_id text,
    profile_id text,
    name text NOT NULL,
    description text,
    graph_definition text,
    compiled_plan text,
    version text DEFAULT '1.0.0'::text NOT NULL,
    is_active bigint DEFAULT 1 NOT NULL CHECK (is_active IN (0, 1)),
    is_builtin bigint DEFAULT 0 NOT NULL CHECK (is_builtin IN (0, 1)),
    created_by text,
    created_at bigint NOT NULL,
    updated_by text,
    updated_at bigint NOT NULL,
    slug text,
    display_name text,
    kind text DEFAULT 'login'::text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    draft_editor_json text,
    draft_runtime_base_json text,
    published_version_id text,
    deleted_at bigint,
    template_id text,
CONSTRAINT flows_pkey PRIMARY KEY (id)`,
    flow_versions: `id text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    flow_id text NOT NULL,
    version_number bigint NOT NULL,
    schema_version text NOT NULL,
    runtime_snapshot_json text NOT NULL,
    editor_snapshot_json text,
    validation_result_json text NOT NULL,
    published_by text,
    published_at bigint NOT NULL,
    created_at bigint NOT NULL,
CONSTRAINT flow_versions_pkey PRIMARY KEY (id),
CONSTRAINT flow_versions_unique_version UNIQUE (tenant_id, flow_id, version_number),
CONSTRAINT flow_versions_flow_fk FOREIGN KEY (flow_id) REFERENCES ${dsqlConfigurationTableName(schema, 'flows')}(id) ON DELETE CASCADE`,
    flow_assignments: `id text NOT NULL,
    tenant_id text DEFAULT 'default'::text NOT NULL,
    target_type text NOT NULL,
    target_id text,
    flow_kind text NOT NULL,
    flow_id text NOT NULL,
    enabled bigint DEFAULT 1 NOT NULL CHECK (enabled IN (0, 1)),
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    CONSTRAINT flow_assignments_target_id_check CHECK ((((target_type = 'tenant'::text) AND (target_id IS NULL)) OR ((target_type = ANY (ARRAY['oidc_client'::text, 'saml_sp'::text, 'credential_profile'::text])) AND (target_id IS NOT NULL)))),
    CONSTRAINT flow_assignments_target_type_check CHECK ((target_type = ANY (ARRAY['tenant'::text, 'oidc_client'::text, 'saml_sp'::text, 'credential_profile'::text]))),
CONSTRAINT flow_assignments_pkey PRIMARY KEY (id),
CONSTRAINT flow_assignments_flow_fk FOREIGN KEY (flow_id) REFERENCES ${dsqlConfigurationTableName(schema, 'flows')}(id) ON DELETE CASCADE`,
  };
}

const INDEX_DEFINITIONS = [
  {
    table: 'external_identity_providers',
    name: 'idx_external_idp_tenant_enabled',
    unique: false,
    definition: '(tenant_id, protocol, enabled, priority)',
  },
  {
    table: 'external_identity_providers',
    name: 'idx_external_idp_saml_entity_id',
    unique: true,
    definition:
      "(tenant_id, provider_type, entity_id) WHERE provider_type IN ('saml_idp', 'saml_sp') AND entity_id IS NOT NULL",
  },
  {
    table: 'flows',
    name: 'idx_flows_runtime_kind_status',
    unique: false,
    definition: '(tenant_id, kind, status)',
  },
  {
    table: 'flows',
    name: 'idx_flows_runtime_slug',
    unique: true,
    definition: '(tenant_id, slug) WHERE (deleted_at IS NULL)',
  },
  {
    table: 'flows',
    name: 'idx_flows_template_id',
    unique: false,
    definition: '(tenant_id, template_id)',
  },
  {
    table: 'flow_versions',
    name: 'idx_flow_versions_lookup',
    unique: false,
    definition: '(tenant_id, flow_id, version_number)',
  },
  {
    table: 'flow_versions',
    name: 'idx_flow_versions_published',
    unique: false,
    definition: '(tenant_id, flow_id, published_at)',
  },
  {
    table: 'flow_assignments',
    name: 'idx_flow_assignments_flow',
    unique: false,
    definition: '(tenant_id, flow_id)',
  },
  {
    table: 'flow_assignments',
    name: 'idx_flow_assignments_target',
    unique: true,
    definition: '(tenant_id, target_type, target_id, flow_kind) WHERE (target_id IS NOT NULL)',
  },
  {
    table: 'flow_assignments',
    name: 'idx_flow_assignments_target_unique',
    unique: true,
    definition: '(tenant_id, target_type, target_id, flow_kind) WHERE (target_id IS NOT NULL)',
  },
  {
    table: 'flow_assignments',
    name: 'idx_flow_assignments_tenant_default',
    unique: true,
    definition:
      "(tenant_id, flow_kind) WHERE ((target_type = 'tenant'::text) AND (target_id IS NULL))",
  },
  {
    table: 'flow_assignments',
    name: 'idx_flow_assignments_tenant_default_unique',
    unique: true,
    definition:
      "(tenant_id, flow_kind) WHERE ((target_type = 'tenant'::text) AND (target_id IS NULL))",
  },
] as const;

export function createDsqlConfigurationSchemaPlan(schema: string) {
  assertDsqlConfigurationSchemaName(schema);
  const definitions = tableDefinitions(schema);
  const names = Object.keys(definitions) as DsqlConfigurationTableName[];
  const contracts = names.map((name) => {
    const contract = POSTGRES_RESTORE_TABLE_CONTRACTS.find((item) => item.table === name);
    if (!contract) throw new Error('dsql_configuration_contract_missing');
    return contract;
  });
  // Schema names cannot affect the reusable schema contract digest.
  const canonicalDefinitions = tableDefinitions(`authrim_dsql_configuration_${'0'.repeat(32)}`);
  return {
    formatVersion: 1 as const,
    scope: 'configuration-staging-experiment' as const,
    fullRuntimeReady: false as const,
    schema,
    sourceContractFingerprint: createHash('sha256')
      .update(
        JSON.stringify({ contracts, tables: canonicalDefinitions, indexes: INDEX_DEFINITIONS })
      )
      .digest('hex'),
    tables: names.map((name, index) => ({
      name,
      datasetId: contracts[index].datasetId,
      columns: [...contracts[index].columns],
      sql: `CREATE TABLE ${dsqlConfigurationTableName(schema, name)} (${definitions[name]})`,
    })),
    indexes: INDEX_DEFINITIONS.map((index) => ({
      name: index.name,
      table: index.table,
      unique: index.unique,
      sql: `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ASYNC "${index.name}" ON ${dsqlConfigurationTableName(schema, index.table)} ${index.definition}`,
    })),
  };
}
export type DsqlConfigurationSchemaPlan = ReturnType<typeof createDsqlConfigurationSchemaPlan>;
export async function initializeDsqlConfigurationSchema(
  db: DsqlIdentitySchemaDatabase,
  schema: string,
  options: DsqlIdentitySchemaOptions = {}
): Promise<DsqlConfigurationSchemaPlan> {
  return initializeDsqlEvaluationSchema(
    db,
    createDsqlConfigurationSchemaPlan(schema),
    options,
    'dsql_configuration'
  );
}
