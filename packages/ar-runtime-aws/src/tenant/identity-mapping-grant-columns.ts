/**
 * The exact Admin database rights the tenant runtime's identity mapping ports use
 * (identity-mapping-ports.ts), by table and column: every column a statement names, in its
 * select list, its joins, its filters or its ordering, because PostgreSQL checks column rights on
 * all of them. Anything not listed here is never read or written by those ports.
 *
 * No imports: the maintenance bundle (grants) and the serving bundle (readiness) can both use it.
 */

/** `<admin database>_mapping_reader`: SELECT on these columns only. */
export const IDENTITY_MAPPING_READER_SELECT_COLUMNS = {
  field_mapping_sets: ['activations_json', 'id', 'is_template', 'lifecycle_state', 'tenant_id'],
  field_mapping_versions: [
    'active_snapshot_id',
    'authoring_graph_json',
    'catalog_version_id',
    'compatibility_range',
    'compiled_snapshot_hash',
    'compiled_snapshot_state',
    'compiled_snapshots_json',
    'field_mapping_hash',
    'field_mapping_set_id',
    'id',
    'tenant_id',
    'version_label',
  ],
  schema_catalog_versions: [
    'bundle_hash',
    'catalog_id',
    'compatibility_range',
    'created_at',
    'entries_json',
    'id',
    'lifecycle_state',
    'tenant_id',
    'version_kind',
    'version_label',
  ],
  mapping_profiles: [
    'active_version_id',
    'id',
    'lifecycle_state',
    'owner_scope_id',
    'owner_scope_type',
    'profile_kind',
    'profile_type',
    'tenant_id',
    'updated_at',
  ],
  mapping_profile_versions: [
    'id',
    'lifecycle_state',
    'profile_id',
    'schema_json',
    'tenant_id',
    'version_kind',
  ],
  mapped_identifiers: [
    'account_id',
    'audience',
    'exception_action',
    'identifier_value',
    'record_kind',
    'salt_name',
    'scope_name',
    'tenant_id',
  ],
} as const satisfies Record<string, readonly string[]>;

/**
 * `<admin database>_mapping_review`: one table. The failure count is one
 * `INSERT … ON CONFLICT (tenant_id, item_kind, id) DO UPDATE … WHERE …`, so PostgreSQL needs
 * INSERT on the inserted columns, UPDATE on the updated ones, and SELECT on every column the
 * conflict target, the SET expressions and the WHERE clause read of the existing row.
 */
export const IDENTITY_MAPPING_REVIEW_WRITER_COLUMNS = {
  identity_mapping_reviews: {
    insert: [
      'client_id',
      'created_at',
      'failure_code',
      'first_at',
      'id',
      'item_kind',
      'last_at',
      'mapping_set_id',
      'mapping_tier',
      'occurrence_count',
      'payload_json',
      'status',
      'tenant_id',
      'updated_at',
    ],
    update: ['first_at', 'last_at', 'occurrence_count', 'updated_at'],
    select: [
      'client_id',
      'failure_code',
      'first_at',
      'id',
      'item_kind',
      'last_at',
      'mapping_set_id',
      'mapping_tier',
      'occurrence_count',
      'tenant_id',
      'updated_at',
    ],
  },
} as const;

/** One right of a role: on a table, or on one column of it (as runtime-role-permissions.ts). */
interface ColumnPrivilege {
  table: string;
  privilege: 'SELECT' | 'INSERT' | 'UPDATE';
  column: string;
}

/** The mapping reader's rights, one per column: what its grants give and its readiness checks. */
export function identityMappingReaderPrivileges(): ColumnPrivilege[] {
  return Object.entries(IDENTITY_MAPPING_READER_SELECT_COLUMNS).flatMap(([table, columns]) =>
    columns.map((column) => ({ table, privilege: 'SELECT' as const, column }))
  );
}

/** The review writer's rights, one per column: what its grants give and its readiness checks. */
export function identityMappingReviewWriterPrivileges(): ColumnPrivilege[] {
  return Object.entries(IDENTITY_MAPPING_REVIEW_WRITER_COLUMNS).flatMap(([table, rights]) => [
    ...rights.select.map((column) => ({ table, privilege: 'SELECT' as const, column })),
    ...rights.insert.map((column) => ({ table, privilege: 'INSERT' as const, column })),
    ...rights.update.map((column) => ({ table, privilege: 'UPDATE' as const, column })),
  ]);
}
