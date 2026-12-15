import { assertDsqlProtectedIdentitySchema } from './protected-identity-mutations';

// Pinned consolidated Core v0.6.0 governance objects (0 triggers, 0 DESC indexes, 0 BOOLEAN, 0 JSONB).
// A separate event schema permits SELECT/INSERT-only grants for core_audit_events.
const definitions = [
  [
    'legal_holds',
    `CREATE TABLE public.legal_holds (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 256),
  tenant_id TEXT COLLATE "C" NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 256),
  subject_type TEXT COLLATE "C" NOT NULL DEFAULT 'account' CHECK (subject_type = 'account'),
  subject_id TEXT COLLATE "C" NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 256),
  state TEXT COLLATE "C" NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released', 'expired')),
  reason_code TEXT COLLATE "C" NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 64),
  case_reference TEXT CHECK (case_reference IS NULL OR length(case_reference) BETWEEN 1 AND 256),
  expires_at BIGINT,
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT COLLATE "C" NOT NULL CHECK (length(created_by) BETWEEN 1 AND 256),
  created_at BIGINT NOT NULL,
  released_by TEXT COLLATE "C" CHECK (released_by IS NULL OR length(released_by) BETWEEN 1 AND 256),
  released_at BIGINT,
  release_reason TEXT CHECK (release_reason IS NULL OR length(release_reason) BETWEEN 1 AND 256),
  updated_at BIGINT NOT NULL,
  CHECK (expires_at IS NULL OR expires_at >= created_at),
  CHECK ((state = 'active' AND released_by IS NULL AND released_at IS NULL AND release_reason IS NULL) OR (state IN ('released', 'expired') AND released_by IS NOT NULL AND released_at IS NOT NULL AND release_reason IS NOT NULL)),
  CHECK (released_at IS NULL OR released_at >= created_at),
  CHECK (updated_at >= created_at)
);`,
    [
      "CREATE UNIQUE INDEX idx_legal_holds_one_active_account ON public.legal_holds (tenant_id, subject_id) WHERE subject_type = 'account' AND state = 'active';",
      'CREATE INDEX idx_legal_holds_account_history ON public.legal_holds (tenant_id, subject_id, created_at, id);',
      'CREATE INDEX idx_legal_holds_expiry ON public.legal_holds (state, expires_at, tenant_id, id) WHERE expires_at IS NOT NULL;',
    ],
  ],
  [
    'core_audit_events',
    `CREATE TABLE public.core_audit_events (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  event_category TEXT COLLATE "C" NOT NULL,
  event_type TEXT COLLATE "C" NOT NULL,
  result TEXT COLLATE "C",
  severity TEXT COLLATE "C" NOT NULL DEFAULT 'info',
  actor_type TEXT COLLATE "C",
  actor_id TEXT COLLATE "C",
  account_id TEXT COLLATE "C",
  subject_id TEXT COLLATE "C",
  subject_type TEXT COLLATE "C",
  anonymized_user_id TEXT COLLATE "C",
  client_id TEXT COLLATE "C",
  saml_sp_id TEXT COLLATE "C",
  session_id TEXT COLLATE "C",
  request_id TEXT COLLATE "C",
  resource_type TEXT COLLATE "C",
  resource_id TEXT COLLATE "C",
  flow_id TEXT COLLATE "C",
  flow_version_id TEXT COLLATE "C",
  interaction_id TEXT COLLATE "C",
  node_id TEXT COLLATE "C",
  branch_handle_id TEXT COLLATE "C",
  method TEXT COLLATE "C",
  inquiry_number TEXT COLLATE "C",
  subject_hash TEXT COLLATE "C",
  hold_version BIGINT,
  projection_generation BIGINT,
  ip_address TEXT,
  ip_address_hash TEXT COLLATE "C",
  user_agent TEXT,
  error_code TEXT COLLATE "C",
  error_message TEXT,
  reason_code TEXT COLLATE "C",
  duration_ms BIGINT,
  reason_detail_encrypted TEXT,
  encryption_key_version BIGINT,
  detail_object_catalog_id TEXT COLLATE "C",
  details_object_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  iceberg_state TEXT COLLATE "C" NOT NULL DEFAULT 'none' CHECK (iceberg_state IN ('none', 'prepared', 'committed', 'published', 'aborted')),
  iceberg_storage_generation TEXT COLLATE "C",
  iceberg_record_id TEXT COLLATE "C",
  iceberg_source_dataset TEXT COLLATE "C",
  iceberg_payload_hmac TEXT COLLATE "C",
  iceberg_source_digest TEXT COLLATE "C",
  iceberg_source_token TEXT COLLATE "C",
  iceberg_body_prepared BIGINT NOT NULL DEFAULT 0 CHECK (iceberg_body_prepared IN (0, 1)),
  iceberg_admission_expires_at BIGINT,
  iceberg_admission_completed_at BIGINT,
  iceberg_lease_token TEXT COLLATE "C",
  iceberg_lease_until BIGINT,
  retention_until BIGINT,
  event_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT
);`,
    [
      'CREATE INDEX idx_core_audit_events_tenant_cat_time ON public.core_audit_events (tenant_id, event_category, created_at, id);',
      'CREATE INDEX idx_core_audit_events_account ON public.core_audit_events (tenant_id, account_id, created_at) WHERE account_id IS NOT NULL;',
      "CREATE UNIQUE INDEX idx_core_audit_events_hold_ver ON public.core_audit_events (resource_id, hold_version) WHERE event_category = 'legal_hold' AND hold_version IS NOT NULL;",
    ],
  ],
  [
    'core_event_outbox',
    `CREATE TABLE public.core_event_outbox (
  id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
  tenant_id TEXT COLLATE "C" NOT NULL DEFAULT 'default',
  outbox_kind TEXT COLLATE "C" NOT NULL CHECK (outbox_kind IN ('account_lifecycle', 'account_routing', 'account_webhook', 'plugin_hook', 'legal_hold_projection', 'lookup_retention_projection', 'guest_deletion_audit', 'tenant_placement_migration', 'credential_revocation')),
  topic TEXT COLLATE "C" NOT NULL DEFAULT 'core.event',
  event_type TEXT COLLATE "C" NOT NULL,
  event_version BIGINT NOT NULL DEFAULT 1,
  subject_type TEXT COLLATE "C",
  subject_id TEXT COLLATE "C",
  operation_id TEXT COLLATE "C",
  plugin_installation_id TEXT COLLATE "C",
  dedupe_key TEXT COLLATE "C",
  sequence_number BIGINT,
  route_generation BIGINT,
  route_schema_version BIGINT,
  hmac_key_generation BIGINT,
  fencing_token BIGINT,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending' CHECK (status IN ('prepared', 'queued', 'pending', 'leased', 'locked', 'processing', 'retry', 'waiting_retry', 'succeeded', 'delivered', 'applied', 'blocked', 'failed', 'dead_letter', 'dead_lettered', 'canceled', 'cancelled')),
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts BIGINT NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
  next_attempt_at BIGINT,
  lease_owner TEXT COLLATE "C",
  claim_token TEXT COLLATE "C",
  lease_expires_at BIGINT,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload_json::jsonb) = 'object'),
  metadata_json TEXT CHECK (metadata_json IS NULL OR (jsonb_typeof(metadata_json::jsonb) = 'object')),
  last_error_code TEXT COLLATE "C",
  last_error_detail TEXT,
  completed_at BIGINT,
  dead_lettered_at BIGINT,
  canceled_at BIGINT,
  delete_after BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);`,
    [
      'CREATE UNIQUE INDEX idx_core_event_outbox_dedupe ON public.core_event_outbox (tenant_id, outbox_kind, dedupe_key) WHERE dedupe_key IS NOT NULL;',
      'CREATE INDEX idx_core_event_outbox_dispatch ON public.core_event_outbox (outbox_kind, status, next_attempt_at, created_at);',
      'CREATE INDEX idx_core_event_outbox_subject ON public.core_event_outbox (tenant_id, outbox_kind, subject_id, sequence_number) WHERE subject_id IS NOT NULL;',
    ],
  ],
] as const;

export function createDsqlGovernanceSchemaPlan(coreSchema: string, eventSchema: string) {
  assertDsqlProtectedIdentitySchema(coreSchema);
  assertDsqlProtectedIdentitySchema(eventSchema);
  if (coreSchema === eventSchema) throw new Error('dsql_governance_event_schema_must_be_separate');
  const qualify = (sql: string) =>
    sql.replace(
      /public\.(\w+)/gu,
      (_, name: string) => `"${name === 'core_audit_events' ? eventSchema : coreSchema}"."${name}"`
    );
  const tables: { name: string; sql: string }[] = definitions.map(([name, sql]) => ({
    name,
    sql: qualify(sql.endsWith(';') ? sql.slice(0, -1) : sql),
  }));
  tables.push({
    name: 'authrim_governance_mutation_receipts',
    sql: `CREATE TABLE "${coreSchema}"."authrim_governance_mutation_receipts" (
    tenant_id TEXT NOT NULL, operation_id TEXT NOT NULL, input_sha256 TEXT NOT NULL,
    source_json TEXT NOT NULL, applied BIGINT NOT NULL CHECK (applied IN (0, 1)), created_at BIGINT NOT NULL,
    PRIMARY KEY(tenant_id,operation_id))`,
  });
  const indexes = definitions.flatMap(([table, , items]) =>
    items.map((sql) => {
      const name = sql.match(/INDEX (\w+)/u)?.[1] ?? '';
      return {
        table,
        name,
        sql: qualify(sql.replace(' INDEX ', ' INDEX ASYNC ')),
      };
    })
  );
  return {
    scope: 'protected-account-governance' as const,
    fullRuntimeReady: false as const,
    coreSchema,
    eventSchema,
    tables,
    indexes,
    requiredRuntimeEventPrivileges: ['USAGE', 'SELECT', 'INSERT'] as const,
    forbiddenRuntimeParentPrivileges: {
      legal_holds: ['DELETE', 'TRUNCATE', 'OWNERSHIP'] as const,
      identity_accounts: ['DELETE', 'TRUNCATE', 'OWNERSHIP'] as const,
    },
    forbiddenRuntimeEventPrivileges: [
      'UPDATE',
      'DELETE',
      'TRUNCATE',
      'CREATE',
      'OWNERSHIP',
    ] as const,
  };
}
