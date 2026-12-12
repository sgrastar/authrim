import type { PreparedStatement } from '../db/adapter';

// Portable row validation and target-local SQL only. Keep backend adapters, bindings and
// physical-source authorization in guest-pii-erasure so Node restoration tools stay portable.
/** Raw authentication/profile sources in the consolidated v0.6.0 PII schema. */
export const GUEST_PII_ERASURE_TABLES = [
  'linked_identities',
  'subject_identifiers',
  'account_pii_records',
  'pii_identity_operations',
  'pii_audit_events',
  'pii_event_outbox',
  // Guest cleanup can remove its exact anonymization mapping; tombstones/markers are untouched.
  'pii_erasure_tombstones',
] as const;
export type GuestPiiErasureTable = (typeof GUEST_PII_ERASURE_TABLES)[number];

export interface GuestPiiErasureMarker {
  schema_version: 1;
  tenant_id: string;
  user_id: string;
  account_id: string;
  account_route_generation: number;
  state: 'erasing' | 'deleted';
  revision: number;
  operation_id: string | null;
  boundary_id: string | null;
  source_started_at_ms: number | null;
  permit_table: GuestPiiErasureTable | null;
  permit_keys_json: string | null;
}

export const GUEST_PII_MARKER_TABLE = 'pii_erasure_tombstones';
export const GUEST_PII_EPOCH_TABLE = 'pii_coordination_state';
export const SELECT_GUEST_PII_MARKER_COLUMNS_SQL = `1 AS schema_version, tenant_id, user_id, account_id, account_route_generation, erasure_state AS state, revision, operation_id, boundary_id, source_started_at_ms, permit_table, permit_keys_json`;

const rejected = (code: string): never => {
  throw new Error(`guest_pii_erasure_${code}`);
};

function id(value: unknown, maximum = 256): string {
  if (
    typeof value !== 'string' ||
    !value ||
    new TextEncoder().encode(value).byteLength > maximum ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    return rejected('identity_invalid');
  return value;
}

function integer(value: unknown, minimum = 1): number {
  const number =
    typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < minimum)
    return rejected('revision_invalid');
  return number;
}

export function normalizeGuestPiiErasureMarker(
  row: Record<string, unknown>
): GuestPiiErasureMarker {
  const rawState = row.state ?? row.erasure_state;
  const marker: GuestPiiErasureMarker = {
    schema_version: (row.schema_version === undefined ? 1 : integer(row.schema_version)) as 1,
    tenant_id: id(row.tenant_id),
    user_id: id(row.user_id),
    account_id: id(row.account_id, 512),
    account_route_generation: integer(row.account_route_generation),
    state: rawState as GuestPiiErasureMarker['state'],
    revision: integer(row.revision),
    operation_id: row.operation_id === null ? null : id(row.operation_id),
    boundary_id: row.boundary_id === null ? null : id(row.boundary_id),
    source_started_at_ms:
      row.source_started_at_ms === null ? null : integer(row.source_started_at_ms),
    permit_table: (row.permit_table ?? null) as GuestPiiErasureTable | null,
    permit_keys_json: (row.permit_keys_json ?? null) as string | null,
  };
  if (
    marker.schema_version !== 1 ||
    !['erasing', 'deleted'].includes(marker.state) ||
    (marker.state === 'deleted' &&
      [
        marker.operation_id,
        marker.boundary_id,
        marker.source_started_at_ms,
        marker.permit_table,
        marker.permit_keys_json,
      ].some((value) => value !== null)) ||
    (marker.state === 'erasing' &&
      [marker.operation_id, marker.boundary_id, marker.source_started_at_ms].some(
        (value) => value === null
      )) ||
    marker.permit_table !== null ||
    marker.permit_keys_json !== null
  )
    return rejected('marker_invalid');
  return marker;
}

export function guestPiiEpochSqlGuard(sql: string, params: unknown[]): PreparedStatement {
  return {
    sql: `UPDATE ${GUEST_PII_EPOCH_TABLE} SET epoch_or_version=CASE WHEN (${sql}) THEN epoch_or_version+1 ELSE NULL END WHERE scope_id='__shard__' AND namespace='guest_mutation_epoch' AND state_key='singleton'`,
    params,
  };
}

export type GuestPiiDeletedMarker = GuestPiiErasureMarker & { state: 'deleted' };
const MARKER_COLUMNS = [
  'schema_version',
  'tenant_id',
  'user_id',
  'account_id',
  'account_route_generation',
  'state',
  'revision',
  'operation_id',
  'boundary_id',
  'source_started_at_ms',
  'permit_table',
  'permit_keys_json',
] as const;

/** Closed DR row: no timestamps, operation identifiers or permits survive terminal compaction. */
export function normalizeGuestPiiDeletedMarker(value: unknown): GuestPiiDeletedMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return rejected('terminal_invalid');
  const record = value as Record<string, unknown>;
  // Accept both exact 12-column wire objects and physical `pii_erasure_tombstones` guest_marker rows.
  const isPhysicalRow =
    record.erasure_kind === 'guest_marker' &&
    Object.prototype.hasOwnProperty.call(record, 'erasure_state');
  if (
    !isPhysicalRow &&
    (Object.keys(record).length !== MARKER_COLUMNS.length ||
      Object.keys(record).some((key) => !(MARKER_COLUMNS as readonly string[]).includes(key)))
  ) {
    return rejected('terminal_invalid');
  }
  const marker = normalizeGuestPiiErasureMarker(record);
  if (marker.state !== 'deleted') return rejected('terminal_invalid');
  return { ...marker, state: 'deleted' };
}

/** Trusted target-local lease predicate only; never accept HTTP SQL or an historical source permit. */
export function prepareRestoredGuestPiiDeletedMarker(
  value: unknown,
  targetGuard: { where: string; params: unknown[] }
): PreparedStatement[] {
  const marker = normalizeGuestPiiDeletedMarker(value);
  if (!targetGuard.where.trim()) return rejected('restore_guard_invalid');
  const identity = `tenant_id=? AND erasure_kind='guest_marker' AND record_id=? AND user_id=? AND account_id=? AND account_route_generation=? AND erasure_state='deleted' AND revision=? AND operation_id IS NULL AND boundary_id IS NULL AND source_started_at_ms IS NULL AND permit_table IS NULL AND permit_keys_json IS NULL`;
  const exact = [
    marker.tenant_id,
    marker.user_id,
    marker.user_id,
    marker.account_id,
    marker.account_route_generation,
    marker.revision,
  ];
  const collision = `tenant_id=? AND erasure_kind='guest_marker' AND (user_id=? OR account_id=?)`;
  const collisionParams = [marker.tenant_id, marker.user_id, marker.account_id];
  return [
    guestPiiEpochSqlGuard(
      `(${targetGuard.where}) AND NOT EXISTS(SELECT 1 FROM ${GUEST_PII_MARKER_TABLE} WHERE ${collision} AND NOT (${identity}))`,
      [...targetGuard.params, ...collisionParams, ...exact]
    ),
    {
      sql: `INSERT INTO ${GUEST_PII_MARKER_TABLE}(tenant_id,erasure_kind,record_id,user_id,account_id,account_route_generation,erasure_state,revision,operation_id,boundary_id,source_started_at_ms,permit_table,permit_keys_json,created_at,updated_at) SELECT ?,'guest_marker',?,?,?,?,'deleted',?,NULL,NULL,NULL,NULL,NULL,0,0 WHERE (${targetGuard.where}) AND NOT EXISTS(SELECT 1 FROM ${GUEST_PII_MARKER_TABLE} WHERE ${collision})`,
      params: [...exact, ...targetGuard.params, ...collisionParams],
    },
    guestPiiEpochSqlGuard(
      `(${targetGuard.where}) AND EXISTS(SELECT 1 FROM ${GUEST_PII_MARKER_TABLE} WHERE ${identity})`,
      [...targetGuard.params, ...exact]
    ),
  ];
}
