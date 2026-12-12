-- Migration: 007_consolidate_mapping_federation_vault.sql
-- Stream: admin-d1
-- Description: Consolidate 56 Identity Mapping, Schema Catalog, Profile, Mapped Identifier,
--              Federation, and Secret/Key Vault tables (and 4 mapping_* triggers) into 11
--              trigger-free, cloud-neutral 1:1 tables:
--                1. field_mapping_sets
--                2. field_mapping_versions
--                3. schema_catalogs
--                4. schema_catalog_versions
--                5. mapping_profiles
--                6. mapping_profile_versions
--                7. mapped_identifiers
--                8. identity_mapping_reviews
--                9. federation_trust_sources
--               10. federation_saml_runtime_entities
--               11. secret_key_vault

DROP TRIGGER IF EXISTS mapping_step_inputs_owner_insert;
DROP TRIGGER IF EXISTS mapping_step_inputs_owner_update;
DROP TRIGGER IF EXISTS mapping_rules_graph_insert;
DROP TRIGGER IF EXISTS mapping_rules_graph_update;

DROP TABLE IF EXISTS mapping_transform_step_inputs;
DROP TABLE IF EXISTS mapping_transform_steps;
DROP TABLE IF EXISTS mapping_rule_edges;
DROP TABLE IF EXISTS mapping_validation_rules;
DROP TABLE IF EXISTS mapping_rules;
DROP TABLE IF EXISTS mapping_conflict_rules;
DROP TABLE IF EXISTS mapping_release_rules;
DROP TABLE IF EXISTS compiled_mapping_snapshots;
DROP TABLE IF EXISTS dependency_graph_snapshots;
DROP TABLE IF EXISTS field_mapping_activations;
DROP TABLE IF EXISTS credential_profile_versions;
DROP TABLE IF EXISTS credential_profiles;
DROP TABLE IF EXISTS destination_profile_versions;
DROP TABLE IF EXISTS destination_profiles;
DROP TABLE IF EXISTS source_profile_versions;
DROP TABLE IF EXISTS source_authority_contracts;
DROP TABLE IF EXISTS source_profile_parse_drafts;
DROP TABLE IF EXISTS source_profiles;
DROP TABLE IF EXISTS field_mapping_versions;
DROP TABLE IF EXISTS field_mapping_sets;
DROP TABLE IF EXISTS mapping_templates;
DROP TABLE IF EXISTS mapping_events;

DROP TABLE IF EXISTS field_catalog_entries;
DROP TABLE IF EXISTS field_catalog_versions;
DROP TABLE IF EXISTS field_catalogs;
DROP TABLE IF EXISTS custom_field_catalog_entries;
DROP TABLE IF EXISTS attribute_field_registry;
DROP TABLE IF EXISTS attribute_group_registry;
DROP TABLE IF EXISTS external_schema_catalogs;
DROP TABLE IF EXISTS protocol_schema_catalogs;

DROP TABLE IF EXISTS mapped_identifier_values;
DROP TABLE IF EXISTS identifier_source_values;
DROP TABLE IF EXISTS mapped_identifier_exceptions;
DROP TABLE IF EXISTS retired_identifier_values;

DROP TABLE IF EXISTS identity_mapping_failures;
DROP TABLE IF EXISTS identity_mapping_test_users;
DROP TABLE IF EXISTS review_tasks;
DROP TABLE IF EXISTS review_task_groups;

DROP TABLE IF EXISTS federation_saml_runtime_entities;
DROP TABLE IF EXISTS federation_metadata_entity_summaries;
DROP TABLE IF EXISTS federation_metadata_documents;
DROP TABLE IF EXISTS federation_trust_anchors;
DROP TABLE IF EXISTS federation_trust_chains;
DROP TABLE IF EXISTS federation_trust_context_snapshots;
DROP TABLE IF EXISTS federation_trust_scope_bindings;
DROP TABLE IF EXISTS federation_entity_statements;
DROP TABLE IF EXISTS federation_selected_entity_import_events;
DROP TABLE IF EXISTS federation_trust_sources;

DROP TABLE IF EXISTS key_material_refs;
DROP TABLE IF EXISTS key_versions;
DROP TABLE IF EXISTS key_registries;
DROP TABLE IF EXISTS key_access_events;
DROP TABLE IF EXISTS credential_secret_bodies;
DROP TABLE IF EXISTS credential_secret_metadata;
DROP TABLE IF EXISTS logging_key_material_bodies;
DROP TABLE IF EXISTS agent_secret_refs;

-- 1. field_mapping_sets (field_mapping_sets + field_mapping_activations + mapping_templates)
CREATE TABLE field_mapping_sets (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  field_mapping_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  owner_scope_type TEXT NOT NULL DEFAULT 'tenant',
  owner_scope_id TEXT,
  is_template INTEGER NOT NULL DEFAULT 0 CHECK (is_template IN (0, 1)),
  template_scope TEXT,
  template_json TEXT CHECK (
    template_json IS NULL OR (json_valid(template_json) AND json_type(template_json) = 'object')
  ),
  active_version_id TEXT,
  activations_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(activations_json) AND json_type(activations_json) = 'array'
  ),
  lifecycle_state TEXT NOT NULL DEFAULT 'draft',
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, is_template, field_mapping_key),
  CHECK (
    (is_template = 0 AND template_json IS NULL)
    OR (is_template = 1 AND template_json IS NOT NULL)
  )
);

CREATE INDEX idx_field_mapping_sets_tenant_state
  ON field_mapping_sets(tenant_id, is_template, lifecycle_state, updated_at);

-- 2. field_mapping_versions (field_mapping_versions + rules + edges + steps + step_inputs + policies + snapshots)
CREATE TABLE field_mapping_versions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  field_mapping_set_id TEXT NOT NULL,
  version_label TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL DEFAULT 'draft',
  field_mapping_hash TEXT NOT NULL,
  compatibility_range TEXT,
  author_id TEXT,
  restore_id TEXT CHECK (restore_id IS NULL OR length(restore_id) > 0),
  authoring_graph_json TEXT NOT NULL DEFAULT '{"rules":[]}' CHECK (
    json_valid(authoring_graph_json) AND json_type(authoring_graph_json) = 'object'
  ),
  policies_json TEXT NOT NULL DEFAULT '{"release_rules":[],"conflict_rules":[]}' CHECK (
    json_valid(policies_json) AND json_type(policies_json) = 'object'
  ),
  compiled_snapshots_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(compiled_snapshots_json) AND json_type(compiled_snapshots_json) = 'array'
  ),
  dependency_graphs_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(dependency_graphs_json) AND json_type(dependency_graphs_json) = 'array'
  ),
  active_snapshot_id TEXT,
  catalog_version_id TEXT,
  compiled_snapshot_hash TEXT,
  compiled_snapshot_state TEXT,
  published_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, field_mapping_set_id, version_label),
  FOREIGN KEY (field_mapping_set_id) REFERENCES field_mapping_sets(id) ON DELETE CASCADE
);

CREATE INDEX idx_field_mapping_versions_state
  ON field_mapping_versions(tenant_id, lifecycle_state, updated_at);
CREATE INDEX idx_field_mapping_versions_set
  ON field_mapping_versions(tenant_id, field_mapping_set_id, created_at);

-- 3. schema_catalogs (field_catalogs + attribute_group_registry + external_schema_catalogs + protocol_schema_catalogs)
CREATE TABLE schema_catalogs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  catalog_kind TEXT NOT NULL CHECK (
    catalog_kind IN ('field_catalog', 'attribute_group', 'external_schema', 'protocol_schema')
  ),
  catalog_key TEXT NOT NULL,
  display_name TEXT,
  description TEXT,
  owner_scope_type TEXT NOT NULL DEFAULT 'tenant',
  owner_scope_id TEXT,
  protocol TEXT,
  group_type TEXT,
  source_type TEXT,
  source_id TEXT,
  schema_version TEXT,
  schema_json TEXT CHECK (
    schema_json IS NULL OR json_valid(schema_json)
  ),
  imported_at INTEGER,
  lifecycle_state TEXT NOT NULL DEFAULT 'draft',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX ux_schema_catalogs_field_catalog
  ON schema_catalogs(tenant_id, catalog_key)
  WHERE catalog_kind = 'field_catalog';
CREATE UNIQUE INDEX ux_schema_catalogs_attr_group_null_scope
  ON schema_catalogs(tenant_id, owner_scope_type, protocol, group_type, catalog_key)
  WHERE catalog_kind = 'attribute_group' AND owner_scope_id IS NULL;
CREATE UNIQUE INDEX ux_schema_catalogs_attr_group_scoped
  ON schema_catalogs(tenant_id, owner_scope_type, owner_scope_id, protocol, group_type, catalog_key)
  WHERE catalog_kind = 'attribute_group' AND owner_scope_id IS NOT NULL;
CREATE UNIQUE INDEX ux_schema_catalogs_protocol_null_ver
  ON schema_catalogs(tenant_id, protocol, catalog_key)
  WHERE catalog_kind = 'protocol_schema' AND schema_version IS NULL;
CREATE UNIQUE INDEX ux_schema_catalogs_protocol_versioned
  ON schema_catalogs(tenant_id, protocol, catalog_key, schema_version)
  WHERE catalog_kind = 'protocol_schema' AND schema_version IS NOT NULL;
CREATE INDEX idx_schema_catalogs_tenant_kind
  ON schema_catalogs(tenant_id, catalog_kind, lifecycle_state, updated_at);

-- 4. schema_catalog_versions (field_catalog_versions + field_catalog_entries + custom_field_catalog_entries + attribute_field_registry)
CREATE TABLE schema_catalog_versions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  version_kind TEXT NOT NULL CHECK (
    version_kind IN ('catalog_version', 'custom_field', 'attribute_field')
  ),
  catalog_id TEXT,
  version_label TEXT,
  bundle_hash TEXT,
  compatibility_range TEXT,
  entries_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(entries_json) AND json_type(entries_json) = 'array'
  ),
  catalog_entry_id TEXT,
  owner_scope_type TEXT NOT NULL DEFAULT 'tenant',
  owner_scope_id TEXT,
  protocol TEXT,
  field_key TEXT,
  display_name TEXT,
  value_type TEXT,
  classification TEXT NOT NULL DEFAULT 'internal',
  surfaces_json TEXT CHECK (
    surfaces_json IS NULL OR (json_valid(surfaces_json) AND json_type(surfaces_json) = 'array')
  ),
  lifecycle_state TEXT NOT NULL DEFAULT 'draft',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (catalog_id) REFERENCES schema_catalogs(id) ON DELETE CASCADE,
  CHECK (
    (version_kind = 'catalog_version' AND catalog_id IS NOT NULL AND version_label IS NOT NULL AND bundle_hash IS NOT NULL)
    OR (version_kind = 'custom_field' AND field_key IS NOT NULL AND display_name IS NOT NULL AND value_type IS NOT NULL)
    OR (version_kind = 'attribute_field' AND protocol IS NOT NULL AND field_key IS NOT NULL AND display_name IS NOT NULL AND surfaces_json IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_schema_catalog_versions_label
  ON schema_catalog_versions(tenant_id, catalog_id, version_label)
  WHERE version_kind = 'catalog_version';
CREATE UNIQUE INDEX ux_schema_catalog_versions_custom_key
  ON schema_catalog_versions(tenant_id, field_key)
  WHERE version_kind = 'custom_field';
CREATE UNIQUE INDEX ux_schema_catalog_versions_attr_null_scope
  ON schema_catalog_versions(tenant_id, owner_scope_type, protocol, field_key)
  WHERE version_kind = 'attribute_field' AND owner_scope_id IS NULL;
CREATE UNIQUE INDEX ux_schema_catalog_versions_attr_scoped
  ON schema_catalog_versions(tenant_id, owner_scope_type, owner_scope_id, protocol, field_key)
  WHERE version_kind = 'attribute_field' AND owner_scope_id IS NOT NULL;
CREATE INDEX idx_schema_catalog_versions_tenant_kind
  ON schema_catalog_versions(tenant_id, version_kind, catalog_id, lifecycle_state);

-- 5. mapping_profiles (source_profiles + destination_profiles + credential_profiles)
CREATE TABLE mapping_profiles (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  profile_kind TEXT NOT NULL CHECK (profile_kind IN ('source', 'destination', 'credential')),
  profile_type TEXT,
  profile_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  owner_scope_type TEXT NOT NULL DEFAULT 'tenant',
  owner_scope_id TEXT,
  base_profile_id TEXT,
  lifecycle_state TEXT NOT NULL DEFAULT 'draft',
  active_version_id TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  CHECK (
    (profile_kind IN ('source', 'destination') AND profile_type IS NOT NULL)
    OR (profile_kind = 'credential' AND lifecycle_state IN ('draft', 'published', 'disabled'))
  )
);

CREATE UNIQUE INDEX ux_mapping_profiles_source_key
  ON mapping_profiles(tenant_id, profile_key)
  WHERE profile_kind = 'source';
CREATE UNIQUE INDEX ux_mapping_profiles_credential_key
  ON mapping_profiles(tenant_id, profile_key)
  WHERE profile_kind = 'credential';
CREATE UNIQUE INDEX ux_mapping_profiles_dest_null_scope
  ON mapping_profiles(tenant_id, owner_scope_type, profile_type, profile_key)
  WHERE profile_kind = 'destination' AND owner_scope_id IS NULL;
CREATE UNIQUE INDEX ux_mapping_profiles_dest_scoped
  ON mapping_profiles(tenant_id, owner_scope_type, owner_scope_id, profile_type, profile_key)
  WHERE profile_kind = 'destination' AND owner_scope_id IS NOT NULL;
CREATE UNIQUE INDEX ux_mapping_profiles_active_rs_client_scoped
  ON mapping_profiles(tenant_id, owner_scope_id)
  WHERE profile_kind = 'destination'
    AND profile_type = 'resource_server'
    AND owner_scope_type = 'client'
    AND lifecycle_state = 'active'
    AND owner_scope_id IS NOT NULL;
CREATE UNIQUE INDEX ux_mapping_profiles_active_rs_client_null
  ON mapping_profiles(tenant_id)
  WHERE profile_kind = 'destination'
    AND profile_type = 'resource_server'
    AND owner_scope_type = 'client'
    AND lifecycle_state = 'active'
    AND owner_scope_id IS NULL;
CREATE INDEX idx_mapping_profiles_tenant_kind_state
  ON mapping_profiles(tenant_id, profile_kind, profile_type, lifecycle_state, updated_at);
CREATE INDEX idx_mapping_profiles_owner
  ON mapping_profiles(profile_kind, owner_scope_type, owner_scope_id, profile_type);

-- 6. mapping_profile_versions (source_profile_versions + source_authority_contracts + source_profile_parse_drafts + destination_profile_versions + credential_profile_versions)
CREATE TABLE mapping_profile_versions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  version_kind TEXT NOT NULL CHECK (
    version_kind IN (
      'source_version',
      'source_parse_draft',
      'source_authority_contract',
      'destination_version',
      'credential_version'
    )
  ),
  profile_id TEXT,
  version_label TEXT,
  version_number INTEGER CHECK (version_number IS NULL OR version_number > 0),
  lifecycle_state TEXT NOT NULL DEFAULT 'draft',
  source_type TEXT,
  source_id TEXT,
  schema_hash TEXT,
  schema_json TEXT CHECK (schema_json IS NULL OR json_valid(schema_json)),
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(details_json) AND json_type(details_json) = 'object'
  ),
  credential_configuration_id TEXT,
  issuance_flow_id TEXT,
  issuance_flow_version_id TEXT,
  verification_flow_id TEXT,
  verification_flow_version_id TEXT,
  issuance_mapping_set_id TEXT,
  issuance_mapping_version_id TEXT,
  issuance_mapping_snapshot_hash TEXT,
  verification_mapping_set_id TEXT,
  verification_mapping_version_id TEXT,
  verification_mapping_snapshot_hash TEXT,
  offer_ttl_seconds INTEGER CHECK (
    offer_ttl_seconds IS NULL OR (offer_ttl_seconds BETWEEN 60 AND 900)
  ),
  maximum_attribute_age_seconds INTEGER CHECK (
    maximum_attribute_age_seconds IS NULL OR (maximum_attribute_age_seconds BETWEEN 60 AND 2592000)
  ),
  transaction_code_required INTEGER CHECK (
    transaction_code_required IS NULL OR transaction_code_required IN (0, 1)
  ),
  priority INTEGER NOT NULL DEFAULT 0,
  reviewed_at INTEGER,
  activated_at INTEGER,
  expires_at INTEGER,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (profile_id) REFERENCES mapping_profiles(id) ON DELETE CASCADE,
  FOREIGN KEY (issuance_mapping_set_id) REFERENCES field_mapping_sets(id),
  FOREIGN KEY (issuance_mapping_version_id) REFERENCES field_mapping_versions(id),
  FOREIGN KEY (verification_mapping_set_id) REFERENCES field_mapping_sets(id),
  FOREIGN KEY (verification_mapping_version_id) REFERENCES field_mapping_versions(id),
  CHECK (
    (version_kind IN ('source_version', 'destination_version') AND profile_id IS NOT NULL AND version_label IS NOT NULL AND schema_hash IS NOT NULL AND schema_json IS NOT NULL)
    OR (version_kind = 'source_parse_draft' AND source_type IS NOT NULL AND schema_hash IS NOT NULL AND schema_json IS NOT NULL AND expires_at IS NOT NULL)
    OR (version_kind = 'source_authority_contract' AND source_type IS NOT NULL AND source_id IS NOT NULL AND schema_json IS NOT NULL)
    OR (version_kind = 'credential_version' AND profile_id IS NOT NULL AND version_number IS NOT NULL AND lifecycle_state IN ('draft', 'published', 'retired') AND credential_configuration_id IS NOT NULL AND issuance_flow_id IS NOT NULL AND issuance_mapping_set_id IS NOT NULL AND schema_json IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_mapping_profile_versions_label
  ON mapping_profile_versions(tenant_id, profile_id, version_label)
  WHERE version_kind IN ('source_version', 'destination_version');
CREATE UNIQUE INDEX ux_mapping_profile_versions_number
  ON mapping_profile_versions(tenant_id, profile_id, version_number)
  WHERE version_kind = 'credential_version';
CREATE INDEX idx_mapping_profile_versions_profile_state
  ON mapping_profile_versions(tenant_id, version_kind, profile_id, lifecycle_state, updated_at);
CREATE INDEX idx_mapping_profile_versions_issuance_set
  ON mapping_profile_versions(issuance_mapping_set_id)
  WHERE issuance_mapping_set_id IS NOT NULL;
CREATE INDEX idx_mapping_profile_versions_verification_set
  ON mapping_profile_versions(verification_mapping_set_id)
  WHERE verification_mapping_set_id IS NOT NULL;
CREATE INDEX idx_mapping_profile_versions_draft_expiry
  ON mapping_profile_versions(tenant_id, expires_at)
  WHERE version_kind = 'source_parse_draft';

-- 7. mapped_identifiers (mapped_identifier_values + identifier_source_values + mapped_identifier_exceptions + retired_identifier_values)
CREATE TABLE mapped_identifiers (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  record_kind TEXT NOT NULL CHECK (
    record_kind IN ('stored_value', 'source_value', 'exception', 'retired_hmac')
  ),
  scope_name TEXT NOT NULL CHECK (length(scope_name) BETWEEN 1 AND 2200),
  audience TEXT,
  account_id TEXT,
  identifier_value TEXT,
  exception_action TEXT CHECK (exception_action IS NULL OR exception_action IN ('salt', 'block')),
  salt_name TEXT,
  retired_kind TEXT CHECK (retired_kind IS NULL OR retired_kind IN ('stored', 'source')),
  value_hmac TEXT CHECK (value_hmac IS NULL OR length(value_hmac) = 64),
  account_hmac TEXT CHECK (account_hmac IS NULL OR length(account_hmac) = 64),
  key_id TEXT CHECK (key_id IS NULL OR length(key_id) = 16),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (record_kind = 'stored_value' AND audience IS NOT NULL AND account_id IS NOT NULL AND length(account_id) BETWEEN 1 AND 128 AND identifier_value IS NOT NULL AND length(identifier_value) BETWEEN 1 AND 512)
    OR (record_kind = 'source_value' AND account_id IS NOT NULL AND length(account_id) BETWEEN 1 AND 128 AND identifier_value IS NOT NULL AND length(identifier_value) BETWEEN 1 AND 512)
    OR (record_kind = 'exception' AND audience IS NOT NULL AND length(audience) BETWEEN 1 AND 1024 AND account_id IS NOT NULL AND (account_id = '*' OR length(account_id) BETWEEN 1 AND 128) AND ((exception_action = 'salt' AND salt_name IS NOT NULL) OR (exception_action = 'block' AND salt_name IS NULL)))
    OR (record_kind = 'retired_hmac' AND retired_kind IS NOT NULL AND value_hmac IS NOT NULL AND account_hmac IS NOT NULL AND key_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_mapped_identifiers_stored_account
  ON mapped_identifiers(tenant_id, scope_name, audience, account_id)
  WHERE record_kind = 'stored_value';
CREATE UNIQUE INDEX ux_mapped_identifiers_stored_value
  ON mapped_identifiers(tenant_id, scope_name, audience, identifier_value)
  WHERE record_kind = 'stored_value';
CREATE UNIQUE INDEX ux_mapped_identifiers_source_account
  ON mapped_identifiers(tenant_id, scope_name, account_id)
  WHERE record_kind = 'source_value';
CREATE UNIQUE INDEX ux_mapped_identifiers_source_value
  ON mapped_identifiers(tenant_id, scope_name, identifier_value)
  WHERE record_kind = 'source_value';
CREATE UNIQUE INDEX ux_mapped_identifiers_exception
  ON mapped_identifiers(tenant_id, scope_name, account_id, audience)
  WHERE record_kind = 'exception';
CREATE UNIQUE INDEX ux_mapped_identifiers_retired
  ON mapped_identifiers(tenant_id, retired_kind, scope_name, value_hmac, account_hmac)
  WHERE record_kind = 'retired_hmac';
CREATE INDEX idx_mapped_identifiers_account
  ON mapped_identifiers(tenant_id, record_kind, account_id)
  WHERE account_id IS NOT NULL;

-- 8. identity_mapping_reviews (identity_mapping_failures + identity_mapping_test_users + review_tasks + review_task_groups)
CREATE TABLE identity_mapping_reviews (
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  item_kind TEXT NOT NULL CHECK (
    item_kind IN ('failure_aggregate', 'test_fixture', 'review_task', 'review_task_group')
  ),
  id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  client_id TEXT CHECK (client_id IS NULL OR length(client_id) BETWEEN 1 AND 256),
  failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 100),
  mapping_tier TEXT CHECK (
    mapping_tier IS NULL OR mapping_tier IN ('client', 'tenant_default', 'platform_default')
  ),
  mapping_set_id TEXT CHECK (mapping_set_id IS NULL OR length(mapping_set_id) BETWEEN 1 AND 200),
  occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (
    occurrence_count BETWEEN 1 AND 9007199254740991
  ),
  first_at INTEGER CHECK (first_at IS NULL OR (first_at BETWEEN 0 AND 9007199254740991)),
  last_at INTEGER CHECK (
    last_at IS NULL OR (first_at IS NOT NULL AND last_at BETWEEN first_at AND 9007199254740991)
  ),
  label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 100),
  position INTEGER CHECK (position IS NULL OR position >= 0),
  task_type TEXT,
  group_key TEXT,
  subject_id TEXT,
  account_id TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  assigned_to TEXT,
  due_at INTEGER,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(payload_json) AND json_type(payload_json) = 'object'
  ),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  PRIMARY KEY (tenant_id, item_kind, id),
  CHECK (
    (item_kind = 'failure_aggregate' AND length(id) = 64 AND client_id IS NOT NULL AND failure_code IS NOT NULL AND first_at IS NOT NULL AND last_at IS NOT NULL)
    OR (item_kind = 'test_fixture' AND length(id) BETWEEN 4 AND 64 AND substr(id, 1, 3) = 'tu_' AND label IS NOT NULL AND position IS NOT NULL AND length(payload_json) <= 8192)
    OR (item_kind = 'review_task' AND task_type IS NOT NULL)
    OR (item_kind = 'review_task_group' AND group_key IS NOT NULL)
  )
);

CREATE UNIQUE INDEX ux_identity_mapping_reviews_group_key
  ON identity_mapping_reviews(tenant_id, group_key)
  WHERE item_kind = 'review_task_group';
CREATE INDEX idx_identity_mapping_reviews_failures_time
  ON identity_mapping_reviews(tenant_id, last_at, id)
  WHERE item_kind = 'failure_aggregate';
CREATE INDEX idx_identity_mapping_reviews_failures_client
  ON identity_mapping_reviews(tenant_id, client_id, last_at, id)
  WHERE item_kind = 'failure_aggregate';
CREATE INDEX idx_identity_mapping_reviews_fixtures_pos
  ON identity_mapping_reviews(tenant_id, position, id)
  WHERE item_kind = 'test_fixture';
CREATE INDEX idx_identity_mapping_reviews_tasks_status
  ON identity_mapping_reviews(tenant_id, status, priority, created_at)
  WHERE item_kind = 'review_task';

-- 9. federation_trust_sources (sources + anchors + chains + context_snapshots + scope_bindings + entity_statements + metadata_documents)
CREATE TABLE federation_trust_sources (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  source_type TEXT NOT NULL,
  source_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL DEFAULT 'draft',
  protocol_payload_json TEXT CHECK (
    protocol_payload_json IS NULL
    OR (json_valid(protocol_payload_json) AND json_type(protocol_payload_json) = 'object')
  ),
  refresh_operation_token TEXT,
  refresh_operation_expires_at INTEGER,
  active_metadata_document_id TEXT,
  active_snapshot_hash TEXT,
  anchors_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(anchors_json) AND json_type(anchors_json) = 'array'
  ),
  scope_bindings_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(scope_bindings_json) AND json_type(scope_bindings_json) = 'array'
  ),
  snapshots_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(snapshots_json) AND json_type(snapshots_json) = 'array'
  ),
  chains_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(chains_json) AND json_type(chains_json) = 'array'
  ),
  entity_statements_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(entity_statements_json) AND json_type(entity_statements_json) = 'array'
  ),
  metadata_documents_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(metadata_documents_json) AND json_type(metadata_documents_json) = 'array'
  ),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, source_type, source_key)
);

CREATE INDEX idx_federation_trust_sources_tenant_state
  ON federation_trust_sources(tenant_id, source_type, lifecycle_state, updated_at);

-- 10. federation_saml_runtime_entities (federation_saml_runtime_entities + federation_metadata_entity_summaries)
CREATE TABLE federation_saml_runtime_entities (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  record_kind TEXT NOT NULL DEFAULT 'runtime_entity' CHECK (
    record_kind IN ('runtime_entity', 'entity_summary')
  ),
  trust_source_id TEXT NOT NULL,
  trust_context_snapshot_hash TEXT,
  metadata_document_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_role TEXT NOT NULL,
  display_name TEXT,
  summary_json TEXT CHECK (
    summary_json IS NULL OR (json_valid(summary_json) AND json_type(summary_json) = 'object')
  ),
  metadata_xml TEXT,
  entity_categories_json TEXT CHECK (
    entity_categories_json IS NULL OR json_valid(entity_categories_json)
  ),
  entity_category_support_json TEXT CHECK (
    entity_category_support_json IS NULL OR json_valid(entity_category_support_json)
  ),
  registration_authority TEXT,
  valid_until TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, record_kind, metadata_document_id, entity_id, entity_role),
  FOREIGN KEY (trust_source_id) REFERENCES federation_trust_sources(id) ON DELETE CASCADE,
  CHECK (
    (record_kind = 'runtime_entity' AND trust_context_snapshot_hash IS NOT NULL AND metadata_xml IS NOT NULL)
    OR (record_kind = 'entity_summary')
  )
);

CREATE INDEX idx_federation_saml_runtime_entities_document
  ON federation_saml_runtime_entities(tenant_id, record_kind, metadata_document_id);
CREATE INDEX idx_federation_saml_runtime_entities_lookup
  ON federation_saml_runtime_entities(tenant_id, record_kind, entity_id, entity_role, trust_source_id);

-- 11. secret_key_vault (key_registries + key_versions + key_material_refs + credential_secret_metadata + credential_secret_bodies + logging_key_material_bodies + agent_secret_refs)
CREATE TABLE secret_key_vault (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  vault_domain TEXT NOT NULL CHECK (
    vault_domain IN (
      'key_registry',
      'key_version',
      'credential_secret',
      'logging_key',
      'agent_secret'
    )
  ),
  parent_id TEXT,
  purpose TEXT,
  resource_type TEXT,
  resource_id TEXT,
  scope_id TEXT,
  scope_json TEXT CHECK (
    scope_json IS NULL OR (json_valid(scope_json) AND json_type(scope_json) = 'object')
  ),
  surface TEXT,
  log_type TEXT,
  plane TEXT,
  active_version_id TEXT,
  version_number INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  algorithm TEXT,
  backend_type TEXT,
  material_ref TEXT,
  material_refs_json TEXT CHECK (
    material_refs_json IS NULL
    OR (json_valid(material_refs_json) AND json_type(material_refs_json) = 'array')
  ),
  envelope_json TEXT CHECK (
    envelope_json IS NULL OR (json_valid(envelope_json) AND json_type(envelope_json) = 'object')
  ),
  metadata_json TEXT CHECK (
    metadata_json IS NULL OR (json_valid(metadata_json) AND json_type(metadata_json) = 'object')
  ),
  created_by TEXT,
  revoked_by TEXT,
  last_transition_id TEXT,
  activated_at INTEGER,
  retired_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (parent_id) REFERENCES secret_key_vault(id),
  CHECK (
    (vault_domain = 'key_registry' AND purpose IS NOT NULL AND scope_json IS NOT NULL)
    OR (vault_domain = 'key_version' AND version_number IS NOT NULL AND algorithm IS NOT NULL)
    OR (vault_domain = 'credential_secret' AND resource_id IS NOT NULL AND backend_type IN ('r2_encrypted_object', 'd1_encrypted_table', 'external_secret_manager') AND version_number IS NOT NULL AND status IN ('active', 'next', 'retiring', 'retired', 'deleted'))
    OR (vault_domain = 'logging_key' AND scope_id IS NOT NULL AND log_type IS NOT NULL AND plane IS NOT NULL AND version_number IS NOT NULL AND envelope_json IS NOT NULL)
    OR (vault_domain = 'agent_secret' AND resource_type IS NOT NULL AND purpose IS NOT NULL AND material_ref IS NOT NULL AND created_by IS NOT NULL AND status IN ('active', 'revoked', 'expired'))
  )
);

CREATE UNIQUE INDEX ux_secret_key_vault_key_version
  ON secret_key_vault(tenant_id, parent_id, version_number)
  WHERE vault_domain = 'key_version';
CREATE UNIQUE INDEX ux_secret_key_vault_agent_provider_key
  ON secret_key_vault(tenant_id, material_ref)
  WHERE vault_domain = 'agent_secret';
CREATE UNIQUE INDEX ux_secret_key_vault_agent_transition
  ON secret_key_vault(last_transition_id)
  WHERE vault_domain = 'agent_secret' AND last_transition_id IS NOT NULL;
CREATE INDEX idx_secret_key_vault_credential_dest
  ON secret_key_vault(resource_id, status, version_number)
  WHERE vault_domain = 'credential_secret';
CREATE INDEX idx_secret_key_vault_logging_scope
  ON secret_key_vault(tenant_id, surface, log_type, plane, version_number)
  WHERE vault_domain = 'logging_key';
CREATE INDEX idx_secret_key_vault_agent_tenant
  ON secret_key_vault(tenant_id, created_at, id)
  WHERE vault_domain = 'agent_secret';


-- Seed platform default canonical field catalog
INSERT INTO schema_catalogs (
  id, tenant_id, catalog_kind, catalog_key, display_name, owner_scope_type,
  lifecycle_state, created_at, updated_at
) VALUES (
  'platform_default_canonical_catalog',
  'platform',
  'field_catalog',
  'authrim.platform_default_canonical',
  'Authrim Platform Default Canonical Catalog',
  'platform',
  'active',
  __AUTHRIM_NOW_EPOCH_MILLISECONDS__,
  __AUTHRIM_NOW_EPOCH_MILLISECONDS__
) ON CONFLICT (id) DO NOTHING;

INSERT INTO schema_catalog_versions (
  id, tenant_id, version_kind, catalog_id, version_label, bundle_hash,
  compatibility_range, entries_json, owner_scope_type, lifecycle_state, created_at, updated_at
) VALUES (
  'platform_default_canonical_catalog_v1',
  'platform',
  'catalog_version',
  'platform_default_canonical_catalog',
  '2026-05-30',
  '0000000000000000000000000000000000000000000000000000000000000001',
  '*',
  '[{"id":"platform_canonical_name","stable_field_id":"field.canonical.name","namespace":"authrim.canonical","path":"name","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"name","ui_group_label":"Name","ui_group_order":10,"ui_field_order":10,"examples_json":"[\"John Doe\",\"山田 太郎\",\"김민준\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_given_name","stable_field_id":"field.canonical.given_name","namespace":"authrim.canonical","path":"given_name","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"name","ui_group_label":"Name","ui_group_order":10,"ui_field_order":20,"examples_json":"[\"John\",\"太郎\",\"민준\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_family_name","stable_field_id":"field.canonical.family_name","namespace":"authrim.canonical","path":"family_name","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"name","ui_group_label":"Name","ui_group_order":10,"ui_field_order":30,"examples_json":"[\"Doe\",\"山田\",\"김\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_middle_name","stable_field_id":"field.canonical.middle_name","namespace":"authrim.canonical","path":"middle_name","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"name","ui_group_label":"Name","ui_group_order":10,"ui_field_order":40,"examples_json":"[\"Quincy\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_nickname","stable_field_id":"field.canonical.nickname","namespace":"authrim.canonical","path":"nickname","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"name","ui_group_label":"Name","ui_group_order":10,"ui_field_order":50,"examples_json":"[\"Johnny\",\"たろう\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_preferred_username","stable_field_id":"field.canonical.preferred_username","namespace":"authrim.canonical","path":"preferred_username","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"name","ui_group_label":"Name","ui_group_order":10,"ui_field_order":60,"examples_json":"[\"jdoe\",\"taro.yamada\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_email","stable_field_id":"field.canonical.email","namespace":"authrim.canonical","path":"email","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"contact","ui_group_label":"Contact","ui_group_order":20,"ui_field_order":10,"examples_json":"[\"john@example.edu\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_email_verified","stable_field_id":"field.canonical.email_verified","namespace":"authrim.canonical","path":"email_verified","target_taxonomy":"canonical","value_type":"boolean","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"contact","ui_group_label":"Contact","ui_group_order":20,"ui_field_order":20,"examples_json":"[true]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_phone_number","stable_field_id":"field.canonical.phone_number","namespace":"authrim.canonical","path":"phone_number","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"contact","ui_group_label":"Contact","ui_group_order":20,"ui_field_order":30,"examples_json":"[\"+1 415 555 0100\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_phone_number_verified","stable_field_id":"field.canonical.phone_number_verified","namespace":"authrim.canonical","path":"phone_number_verified","target_taxonomy":"canonical","value_type":"boolean","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"contact","ui_group_label":"Contact","ui_group_order":20,"ui_field_order":40,"examples_json":"[false]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_address","stable_field_id":"field.canonical.address","namespace":"authrim.canonical","path":"address","target_taxonomy":"canonical","value_type":"json","cardinality":"multi","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"address","ui_group_label":"Address","ui_group_order":30,"ui_field_order":10,"examples_json":"[{\"formatted\":\"1-1 Chiyoda, Chiyoda-ku, Tokyo 100-8111, JP\",\"streetAddress\":\"1-1 Chiyoda\",\"locality\":\"Chiyoda-ku\",\"region\":\"Tokyo\",\"postalCode\":\"100-8111\",\"country\":\"JP\"}]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_address_street_address","stable_field_id":"field.canonical.address_street_address","namespace":"authrim.canonical","path":"address_street_address","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"address","ui_group_label":"Address","ui_group_order":30,"ui_field_order":20,"examples_json":"[\"1-1 Chiyoda\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_address_locality","stable_field_id":"field.canonical.address_locality","namespace":"authrim.canonical","path":"address_locality","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"address","ui_group_label":"Address","ui_group_order":30,"ui_field_order":30,"examples_json":"[\"Chiyoda-ku\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_address_region","stable_field_id":"field.canonical.address_region","namespace":"authrim.canonical","path":"address_region","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"address","ui_group_label":"Address","ui_group_order":30,"ui_field_order":40,"examples_json":"[\"Tokyo\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_address_postal_code","stable_field_id":"field.canonical.address_postal_code","namespace":"authrim.canonical","path":"address_postal_code","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"address","ui_group_label":"Address","ui_group_order":30,"ui_field_order":50,"examples_json":"[\"100-8111\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_address_country","stable_field_id":"field.canonical.address_country","namespace":"authrim.canonical","path":"address_country","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"address","ui_group_label":"Address","ui_group_order":30,"ui_field_order":60,"examples_json":"[\"JP\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_profile","stable_field_id":"field.canonical.profile","namespace":"authrim.canonical","path":"profile","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"profile","ui_group_label":"Profile","ui_group_order":40,"ui_field_order":10,"examples_json":"[\"https://example.edu/users/jdoe\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_picture","stable_field_id":"field.canonical.picture","namespace":"authrim.canonical","path":"picture","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"profile","ui_group_label":"Profile","ui_group_order":40,"ui_field_order":20,"examples_json":"[\"https://example.edu/users/jdoe/photo.jpg\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_website","stable_field_id":"field.canonical.website","namespace":"authrim.canonical","path":"website","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"profile","ui_group_label":"Profile","ui_group_order":40,"ui_field_order":30,"examples_json":"[\"https://jdoe.example.edu\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_birthdate","stable_field_id":"field.canonical.birthdate","namespace":"authrim.canonical","path":"birthdate","target_taxonomy":"canonical","value_type":"date","cardinality":"single","classification":"pii","aliases_json":"[]","validation_json":"{}","ui_group_key":"profile","ui_group_label":"Profile","ui_group_order":40,"ui_field_order":40,"examples_json":"[\"1990-04-12\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_zoneinfo","stable_field_id":"field.canonical.zoneinfo","namespace":"authrim.canonical","path":"zoneinfo","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"profile","ui_group_label":"Profile","ui_group_order":40,"ui_field_order":50,"examples_json":"[\"Asia/Tokyo\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_locale","stable_field_id":"field.canonical.locale","namespace":"authrim.canonical","path":"locale","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"profile","ui_group_label":"Profile","ui_group_order":40,"ui_field_order":60,"examples_json":"[\"ja-JP\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_group_membership","stable_field_id":"field.canonical.group_membership","namespace":"authrim.canonical","path":"group_membership","target_taxonomy":"canonical","value_type":"array","cardinality":"multi","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"access","ui_group_label":"Access","ui_group_order":50,"ui_field_order":10,"examples_json":"[\"library-staff\",\"researcher\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_entitlements","stable_field_id":"field.canonical.entitlements","namespace":"authrim.canonical","path":"entitlements","target_taxonomy":"canonical","value_type":"array","cardinality":"multi","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"access","ui_group_label":"Access","ui_group_order":50,"ui_field_order":20,"examples_json":"[\"publisher:journal:read\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_subject_id","stable_field_id":"field.canonical.subject_id","namespace":"authrim.canonical","path":"subject_id","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"identity","ui_group_label":"Identity","ui_group_order":60,"ui_field_order":10,"examples_json":"[\"user_01HZY9G3V3W0M7K9D2B1N6A8CQ\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_linked_identity","stable_field_id":"field.canonical.linked_identity","namespace":"authrim.canonical","path":"linked_identity","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"identity","ui_group_label":"Identity","ui_group_order":60,"ui_field_order":20,"examples_json":"[\"saml:urn:example:idp:00u123\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000},{"id":"platform_canonical_lifecycle_state","stable_field_id":"field.canonical.lifecycle_state","namespace":"authrim.canonical","path":"lifecycle_state","target_taxonomy":"canonical","value_type":"string","cardinality":"single","classification":"internal","aliases_json":"[]","validation_json":"{}","ui_group_key":"identity","ui_group_label":"Identity","ui_group_order":60,"ui_field_order":30,"examples_json":"[\"active\"]","note":null,"created_at":1748563200000,"updated_at":1748563200000}]',
  'platform',
  'active',
  __AUTHRIM_NOW_EPOCH_MILLISECONDS__,
  __AUTHRIM_NOW_EPOCH_MILLISECONDS__
) ON CONFLICT (id) DO NOTHING;
