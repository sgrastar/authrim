import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import { PostgresAdapter } from '../db/adapters/postgres-adapter';
import {
  guestErasureBoundaryId,
  parseGuestPhysicalPinV2,
  type GuestErasureSourceReceipt,
  type GuestPhysicalPinV2,
  type GuestErasureDrainReceipt,
  type GuestErasureCompletionReceipt,
} from './guest-deletion-receipt';

import {
  GUEST_PII_ERASURE_TABLES,
  GUEST_PII_MARKER_TABLE as MARKER,
  GUEST_PII_EPOCH_TABLE as EPOCH,
  SELECT_GUEST_PII_MARKER_COLUMNS_SQL,
  guestPiiEpochSqlGuard as sqlGuard,
  normalizeGuestPiiErasureMarker as normalizeMarker,
  normalizeGuestPiiDeletedMarker,
  type GuestPiiErasureTable,
  type GuestPiiErasureMarker,
  type GuestPiiDeletedMarker,
} from './guest-pii-erasure-marker';
export {
  GUEST_PII_ERASURE_TABLES,
  SELECT_GUEST_PII_MARKER_COLUMNS_SQL,
  normalizeGuestPiiDeletedMarker,
  prepareRestoredGuestPiiDeletedMarker,
  type GuestPiiErasureTable,
  type GuestPiiErasureMarker,
  type GuestPiiDeletedMarker,
} from './guest-pii-erasure-marker';

export const GUEST_PII_ERASURE_PAGE_SIZE = 16;

export interface GuestPiiErasurePage {
  expectedRevision: number;
  table: GuestPiiErasureTable;
  /** Exact, non-null text keys captured by the authorized bounded Core page. */
  keys: readonly string[];
}

export interface GuestPiiErasurePort {
  tables(): Promise<readonly GuestPiiErasureTable[]>;
  listPage(
    receipt: GuestErasureSourceReceipt,
    request: GuestPiiKeyPageRequest
  ): Promise<GuestPiiKeyPage>;
  start(receipt: GuestErasureSourceReceipt): Promise<GuestPiiErasureMarker>;
  get(receipt: GuestErasureSourceReceipt): Promise<GuestPiiErasureMarker | null>;
  drainPage(
    receipt: GuestErasureDrainReceipt,
    page: GuestPiiErasurePage
  ): Promise<GuestPiiErasureMarker>;
  complete(
    receipt: GuestErasureCompletionReceipt,
    input: { expectedRevision: number }
  ): Promise<GuestPiiErasureMarker>;
}

const PG_TABLES: readonly GuestPiiErasureTable[] = GUEST_PII_ERASURE_TABLES;

const PG_COLUMN_PROFILE: Readonly<Record<GuestPiiErasureTable, string>> = {
  linked_identities:
    'id:text:NO,tenant_id:text:NO,account_id:text:NO,user_id:text:NO,provider_id:text:NO,provider_user_id:text:NO,provider_email:text:YES,provider_name:text:YES,email_verified:int8:NO,provisioning_state:text:NO,access_token_encrypted:text:YES,refresh_token_encrypted:text:YES,token_expires_at:int8:YES,raw_attributes:text:YES,raw_claims:text:YES,profile_data:text:YES,linked_at:int8:NO,last_used_at:int8:YES,last_login_at:int8:YES,updated_at:int8:YES',
  subject_identifiers:
    'id:text:NO,tenant_id:text:NO,account_id:text:NO,user_id:text:NO,subject_id:text:NO,identifier_kind:text:NO,identifier_type:text:NO,identifier_value:text:NO,is_primary:int8:NO,verified_at:int8:YES,verification_method:text:YES,destination_type:text:NO,destination_id:text:NO,client_id:text:YES,sector_identifier:text:YES,identifier_value_hash:text:YES,identifier_storage_ref:text:YES,lifecycle_state:text:NO,created_at:int8:NO,updated_at:int8:NO',
  account_pii_records:
    'tenant_id:text:NO,account_id:text:NO,user_id:text:NO,subject_id:text:NO,lifecycle_state:text:NO,email:text:YES,phone_number:text:YES,preferred_username:text:YES,display_name:text:YES,claims_json:text:NO,custom_attributes_json:text:NO,webhook_snapshot_json:text:YES,version:int8:NO,created_at:int8:NO,updated_at:int8:NO',
  pii_identity_operations:
    'operation_id:text:NO,tenant_id:text:NO,operation_kind:text:NO,account_id:text:NO,user_id:text:NO,state:text:NO,identifier_kind:text:YES,authority:text:YES,operation_mode:text:YES,idempotency_key_sha256:text:YES,request_fingerprint_sha256:text:YES,challenge_id:text:YES,outbox_id:text:YES,client_id:text:YES,initiating_session_ref:text:YES,value_sha256:text:YES,issuer_sha256:text:YES,subject_sha256:text:YES,challenge_verifier:text:YES,raw_payload_json:text:YES,projections_json:text:YES,raw_values_erased_at:int8:YES,attempt_count:int8:NO,attempt_limit:int8:YES,next_attempt_at:int8:YES,expires_at:int8:YES,consumed_at:int8:YES,recent_reauth_verified_at:int8:YES,authoritative_switched_at:int8:YES,completed_at:int8:YES,lease_owner:text:YES,lease_expires_at:int8:YES,fencing_token:int8:NO,error_code:text:YES,created_at:int8:NO,updated_at:int8:NO',
  pii_audit_events:
    'id:text:NO,tenant_id:text:NO,event_kind:text:NO,account_id:text:YES,user_id:text:YES,anonymized_user_id:text:YES,operation_id:text:YES,change_type:text:YES,affected_fields_json:text:YES,values_catalog_ref:text:YES,values_encrypted:text:YES,encryption_key_id:text:YES,encryption_iv:text:YES,actor_user_id:text:YES,actor_type:text:YES,request_id:text:YES,legal_basis:text:YES,consent_reference:text:YES,retention_until:int8:YES,old_value_json:text:YES,new_value_json:text:YES,old_value_sha256:text:YES,new_value_sha256:text:YES,normalization_version:int8:YES,authority_evidence_json:text:YES,verification_evidence_json:text:YES,raw_values_erased_at:int8:YES,created_at:int8:NO',
  pii_event_outbox:
    'id:text:NO,tenant_id:text:NO,topic:text:NO,partition_key:text:NO,sequence_no:int8:YES,payload_json:text:NO,status:text:NO,attempt_count:int8:NO,next_attempt_at:int8:NO,lock_owner:text:YES,lock_expires_at:int8:YES,last_error:text:YES,delivered_at:int8:YES,created_at:int8:NO,updated_at:int8:NO',
  pii_erasure_tombstones:
    'tenant_id:text:NO,erasure_kind:text:NO,record_id:text:NO,user_id:text:NO,account_id:text:YES,anonymized_user_id:text:YES,email_blind_index:text:YES,deleted_at:int8:YES,deleted_by:text:YES,deletion_reason:text:YES,retention_until:int8:YES,deletion_metadata_json:text:YES,erasure_state:text:YES,account_route_generation:int8:YES,revision:int8:NO,operation_id:text:YES,boundary_id:text:YES,source_started_at_ms:int8:YES,permit_table:text:YES,permit_keys_json:text:YES,created_at:int8:NO,updated_at:int8:NO',
};

const PG_PRIMARY_KEYS: Readonly<Record<GuestPiiErasureTable, string>> = {
  linked_identities: 'id',
  subject_identifiers: 'id',
  account_pii_records: 'tenant_id,account_id',
  pii_identity_operations: 'operation_id',
  pii_audit_events: 'id',
  pii_event_outbox: 'id',
  pii_erasure_tombstones: 'tenant_id,erasure_kind,record_id',
};

const PG_SCHEMA_TABLES = new Set([
  'account_pii_records',
  'linked_identities',
  'migration_metadata',
  'pii_audit_events',
  'pii_coordination_state',
  'pii_erasure_tombstones',
  'pii_event_outbox',
  'pii_identity_operations',
  'pii_snapshot_boundaries',
  'screen_responses',
  'subject_identifiers',
  // Installation bookkeeping can exist in either provider profile.
  'authrim_migrations',
  'schema_migrations',
  'tenant_database_migration_state',
]);

const PK: Record<GuestPiiErasureTable, string> = {
  linked_identities: 'id',
  subject_identifiers: 'id',
  account_pii_records: 'account_id',
  pii_identity_operations: 'operation_id',
  pii_audit_events: 'id',
  pii_event_outbox: 'id',
  pii_erasure_tombstones: 'record_id',
};

const PRIMARY = { consistencyClass: 'primary_required' } as const;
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

function exactPin(left: GuestPhysicalPinV2, right: GuestPhysicalPinV2): boolean {
  return (Object.keys(left) as Array<keyof GuestPhysicalPinV2>).every(
    (key) => left[key] === right[key]
  );
}

function matching(marker: GuestPiiErasureMarker, receipt: GuestErasureSourceReceipt): void {
  if (
    marker.tenant_id !== receipt.tenantId ||
    marker.user_id !== receipt.userId ||
    marker.account_id !== receipt.accountId ||
    marker.account_route_generation !== receipt.accountRouteGeneration ||
    (marker.state === 'erasing' &&
      (marker.operation_id !== receipt.operationId ||
        marker.boundary_id !== receipt.boundaryId ||
        marker.source_started_at_ms !== receipt.sourceStartedAtMs))
  )
    rejected('marker_identity_conflict');
}

function markerWhere(receipt: GuestErasureSourceReceipt, revision?: number) {
  return {
    sql: `tenant_id=? AND erasure_kind='guest_marker' AND record_id=? AND user_id=? AND account_id=? AND account_route_generation=? AND erasure_state='erasing'
      AND operation_id=? AND boundary_id=? AND source_started_at_ms=?${revision === undefined ? '' : ' AND revision=?'}`,
    params: [
      receipt.tenantId,
      receipt.userId,
      receipt.userId,
      receipt.accountId,
      receipt.accountRouteGeneration,
      receipt.operationId,
      receipt.boundaryId,
      receipt.sourceStartedAtMs,
      ...(revision === undefined ? [] : [revision]),
    ],
  };
}

function ownerWhere(
  table: GuestPiiErasureTable,
  receipt: GuestErasureSourceReceipt,
  alias = 'source'
) {
  const canonicalAccount = `account:${receipt.userId}`;
  switch (table) {
    case 'account_pii_records':
      return {
        sql: `${alias}.tenant_id=? AND (${alias}.user_id=? OR ${alias}.account_id IN(?,?))`,
        params: [receipt.tenantId, receipt.userId, receipt.accountId, canonicalAccount],
      };
    case 'pii_identity_operations':
      return {
        sql: `${alias}.tenant_id=? AND (${alias}.user_id=? OR ${alias}.account_id IN(?,?,?))`,
        params: [
          receipt.tenantId,
          receipt.userId,
          receipt.accountId,
          receipt.userId,
          canonicalAccount,
        ],
      };
    case 'pii_audit_events':
      return {
        sql: `${alias}.tenant_id=? AND ${alias}.event_kind='identifier_replacement' AND (${alias}.user_id=? OR ${alias}.account_id IN(?,?,?))`,
        params: [
          receipt.tenantId,
          receipt.userId,
          receipt.accountId,
          receipt.userId,
          canonicalAccount,
        ],
      };
    case 'pii_event_outbox':
      return {
        sql: `${alias}.tenant_id=? AND ${alias}.topic='identifier.replacement' AND EXISTS(SELECT 1 FROM pii_identity_operations owner WHERE owner.operation_id=${alias}.partition_key AND owner.tenant_id=? AND (owner.user_id=? OR owner.account_id IN(?,?,?)))`,
        params: [
          receipt.tenantId,
          receipt.tenantId,
          receipt.userId,
          receipt.accountId,
          receipt.userId,
          canonicalAccount,
        ],
      };
    case 'pii_erasure_tombstones':
      return {
        sql: `${alias}.tenant_id=? AND ${alias}.erasure_kind='anonymization_map' AND ${alias}.user_id=?`,
        params: [receipt.tenantId, receipt.userId],
      };
    case 'linked_identities':
    case 'subject_identifiers':
      return {
        sql: `${alias}.tenant_id=? AND ${alias}.user_id=?`,
        params: [receipt.tenantId, receipt.userId],
      };
  }
}

function erased(table: GuestPiiErasureTable, alias = 'source'): string {
  switch (table) {
    case 'account_pii_records':
      return `${alias}.email IS NULL AND ${alias}.phone_number IS NULL AND ${alias}.preferred_username IS NULL AND ${alias}.display_name IS NULL AND ${alias}.claims_json='{}' AND ${alias}.custom_attributes_json='{}' AND ${alias}.webhook_snapshot_json IS NULL AND ${alias}.lifecycle_state='deleted'`;
    case 'pii_identity_operations':
      return `${alias}.raw_payload_json IS NULL AND ${alias}.projections_json IS NULL AND ${alias}.challenge_verifier IS NULL AND ${alias}.raw_values_erased_at IS NOT NULL AND ${alias}.lease_owner IS NULL AND ${alias}.lease_expires_at IS NULL AND ${alias}.next_attempt_at IS NULL AND ((${alias}.operation_kind='identifier_challenge' AND ${alias}.state='consumed' AND ${alias}.consumed_at IS NOT NULL) OR (${alias}.operation_kind='external_unlink' AND ${alias}.state IN('completed','blocked')) OR (${alias}.operation_kind IN('guest_upgrade','identifier_replacement') AND ${alias}.state IN('completed','canceled')))`;
    case 'pii_audit_events':
      return `${alias}.old_value_json IS NULL AND ${alias}.new_value_json IS NULL AND ${alias}.raw_values_erased_at IS NOT NULL`;
    case 'pii_event_outbox':
      return `${alias}.status IN('delivered','blocked') AND ${alias}.lock_owner IS NULL AND ${alias}.lock_expires_at IS NULL`;
    default:
      return '0=1';
  }
}

function effect(
  table: GuestPiiErasureTable,
  receipt: GuestErasureSourceReceipt,
  keys: readonly string[]
): PreparedStatement {
  const owner = ownerWhere(table, receipt);
  const predicate = `${owner.sql} AND source.${PK[table]} IN(${keys.map(() => '?').join(',')})`;
  let patch: string | undefined;
  switch (table) {
    case 'account_pii_records':
      patch =
        "email=NULL,phone_number=NULL,preferred_username=NULL,display_name=NULL,claims_json='{}',custom_attributes_json='{}',webhook_snapshot_json=NULL,lifecycle_state='deleted',version=version+1,updated_at=?";
      break;
    case 'pii_identity_operations':
      patch =
        "state=CASE WHEN operation_kind='identifier_challenge' THEN 'consumed' WHEN state='completed' THEN state WHEN operation_kind='external_unlink' THEN 'blocked' ELSE 'canceled' END,raw_payload_json=NULL,projections_json=NULL,challenge_verifier=NULL,raw_values_erased_at=COALESCE(raw_values_erased_at,?),consumed_at=CASE WHEN operation_kind='identifier_challenge' THEN COALESCE(consumed_at,?) ELSE consumed_at END,error_code=CASE WHEN operation_kind='identifier_challenge' OR state='completed' THEN error_code ELSE 'account_deleted' END,lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=NULL,updated_at=?";
      break;
    case 'pii_audit_events':
      patch =
        'old_value_json=NULL,new_value_json=NULL,raw_values_erased_at=COALESCE(raw_values_erased_at,?)';
      break;
    case 'pii_event_outbox':
      patch =
        "status=CASE WHEN status='delivered' THEN status ELSE 'blocked' END,last_error=CASE WHEN status='delivered' THEN last_error ELSE 'account_deleted' END,lock_owner=NULL,lock_expires_at=NULL,next_attempt_at=0,updated_at=?";
      break;
  }
  const timeParams = patch
    ? Array.from(patch.matchAll(/\?/gu), () => receipt.sourceStartedAtMs)
    : [];
  return {
    sql: patch
      ? `UPDATE ${table} AS source SET ${patch} WHERE ${predicate} AND NOT (${erased(table)})`
      : `DELETE FROM ${table} AS source WHERE ${predicate}`,
    params: [...timeParams, ...owner.params, ...keys],
  };
}

async function checkedBatch(
  database: DatabaseAdapter,
  statements: PreparedStatement[]
): Promise<void> {
  const results = await database.batch(statements);
  if (results.length !== statements.length || results.some((result) => !result.success))
    rejected('batch_unconfirmed');
}

async function assertPhysicalSchema(database: DatabaseAdapter): Promise<void> {
  if (database.getType() !== 'postgres') return;
  const names = [...new Set([...PG_TABLES, MARKER, EPOCH])].map((name) => `'${name}'`).join(',');
  const row = await database.queryOne<{ valid: boolean }>(
    `SELECT current_schema()='public' AND current_setting('session_replication_role')='origin' AND bool_and(COALESCE(to_regclass(name)=to_regclass('public.'||name),FALSE)) AS valid FROM unnest(ARRAY[${names}]) names(name)`,
    [],
    PRIMARY
  );
  if (row?.valid !== true) return rejected('schema_unsupported');
}

async function epoch(database: DatabaseAdapter): Promise<number> {
  const row = await database.queryOne<{ epoch_or_version: number | string }>(
    `SELECT epoch_or_version FROM ${EPOCH} WHERE scope_id='__shard__' AND namespace='guest_mutation_epoch' AND state_key='singleton'`,
    [],
    PRIMARY
  );
  if (!row) return rejected('schema_unsupported');
  return integer(row.epoch_or_version, 0);
}

export interface GuestPiiKeyPageRequest {
  table: GuestPiiErasureTable;
  cursor?: string | null;
  highWater?: string | null;
  limit?: number;
}

export interface GuestPiiKeyPage {
  keys: string[];
  nextCursor: string | null;
  highWater: string | null;
}

export function createGuestPiiErasurePort(
  database: DatabaseAdapter,
  verifiedPiiPin: GuestPhysicalPinV2
): GuestPiiErasurePort {
  const pin = Object.freeze(parseGuestPhysicalPinV2(verifiedPiiPin, 'tenant_pii'));
  const backend = database.getType();
  if (
    (backend !== 'd1' && backend !== 'postgres') ||
    (backend === 'postgres' && !(database instanceof PostgresAdapter))
  )
    return rejected('backend_unsupported');
  const profile = backend === 'postgres' ? PG_TABLES : GUEST_PII_ERASURE_TABLES;
  let schemaPreflight: Promise<void> | undefined;

  async function verifySchema(): Promise<void> {
    await assertPhysicalSchema(database);
    if (backend === 'postgres') {
      const installed = await database.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema='public'`,
        [],
        PRIMARY
      );
      const names = new Set(installed.map((row) => row.table_name));
      if (installed.some((row) => !PG_SCHEMA_TABLES.has(row.table_name)))
        rejected('schema_unsupported');
      if (GUEST_PII_ERASURE_TABLES.some((table) => names.has(table) !== profile.includes(table)))
        rejected('schema_unsupported');
      const columns = await database.query<{ table_name: string; columns: string }>(
        `SELECT table_name,string_agg(column_name||':'||udt_name||':'||is_nullable,',' ORDER BY ordinal_position) AS columns FROM information_schema.columns WHERE table_schema='public' GROUP BY table_name`,
        [],
        PRIMARY
      );
      if (
        profile.some(
          (table) =>
            !columns.some(
              (row) => row.table_name === table && row.columns === PG_COLUMN_PROFILE[table]
            )
        )
      )
        rejected('schema_unsupported');
      const primaryKeys = await database.query<{ table_name: string; key_columns: string }>(
        `SELECT relation.relname AS table_name,string_agg(attribute.attname,',' ORDER BY keys.ordinality) AS key_columns FROM pg_index idx JOIN pg_class relation ON relation.oid=idx.indrelid JOIN pg_namespace namespace ON namespace.oid=relation.relnamespace CROSS JOIN LATERAL unnest(idx.indkey) WITH ORDINALITY keys(attnum,ordinality) JOIN pg_attribute attribute ON attribute.attrelid=relation.oid AND attribute.attnum=keys.attnum WHERE namespace.nspname='public' AND idx.indisprimary GROUP BY relation.relname`,
        [],
        PRIMARY
      );
      if (
        profile.some(
          (table) =>
            !primaryKeys.some(
              (row) => row.table_name === table && row.key_columns === PG_PRIMARY_KEYS[table]
            )
        )
      )
        rejected('schema_unsupported');
      const triggers = await database.query<{ name: string }>(
        `SELECT trigger.tgname AS name FROM pg_trigger trigger
         JOIN pg_class relation ON relation.oid=trigger.tgrelid
         JOIN pg_namespace namespace ON namespace.oid=relation.relnamespace
         WHERE namespace.nspname='public' AND NOT trigger.tgisinternal`,
        [],
        PRIMARY
      );
      if (triggers.length > 0) rejected('schema_unsupported');
    } else {
      const tables = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table'",
        [],
        PRIMARY
      );
      const installed = new Set(tables.map((row) => row.name));
      for (const requiredTable of [...profile, EPOCH]) {
        if (!installed.has(requiredTable)) rejected('schema_unsupported');
      }
      const triggers = await database.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='trigger'",
        [],
        PRIMARY
      );
      if (triggers.length > 0) rejected('schema_unsupported');
    }
  }

  async function preflight(): Promise<void> {
    schemaPreflight ??= verifySchema();
    await schemaPreflight;
    await epoch(database);
  }

  async function scope(input: GuestErasureSourceReceipt): Promise<GuestErasureSourceReceipt> {
    const receipt = { ...input, piiPin: parseGuestPhysicalPinV2(input.piiPin, 'tenant_pii') };
    for (const value of [receipt.tenantId, receipt.userId, receipt.operationId]) id(value);
    id(receipt.accountId, 512);
    if (
      typeof receipt.accountRouteGeneration !== 'number' ||
      typeof receipt.sourceStartedAtMs !== 'number'
    )
      return rejected('source_receipt_invalid');
    integer(receipt.accountRouteGeneration);
    integer(receipt.sourceStartedAtMs);
    if (
      !exactPin(receipt.piiPin, pin) ||
      receipt.boundaryId !== (await guestErasureBoundaryId(receipt.operationId))
    )
      rejected('source_receipt_invalid');
    await preflight();
    return receipt;
  }

  async function getCaptured(
    receipt: GuestErasureSourceReceipt
  ): Promise<GuestPiiErasureMarker | null> {
    const row = await database.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_GUEST_PII_MARKER_COLUMNS_SQL} FROM ${MARKER} WHERE tenant_id=? AND erasure_kind='guest_marker' AND record_id=?`,
      [receipt.tenantId, receipt.userId],
      PRIMARY
    );
    if (!row) return null;
    const marker = normalizeMarker(row);
    matching(marker, receipt);
    return marker;
  }

  async function requireErasing(receipt: GuestErasureSourceReceipt, revision?: number) {
    const marker = await getCaptured(receipt);
    if (
      !marker ||
      marker.state !== 'erasing' ||
      (revision !== undefined && marker.revision !== revision)
    )
      rejected('revision_conflict');
    return marker;
  }

  return {
    async tables() {
      await preflight();
      return [...profile];
    },
    async get(input: GuestErasureSourceReceipt) {
      return getCaptured(await scope(input));
    },
    async start(input: GuestErasureSourceReceipt) {
      const receipt = await scope(input);
      const prior = await getCaptured(receipt);
      if (prior) return prior;
      try {
        await checkedBatch(database, [
          sqlGuard('1=1', []),
          {
            sql: `INSERT INTO ${MARKER}(tenant_id,erasure_kind,record_id,user_id,account_id,account_route_generation,erasure_state,revision,operation_id,boundary_id,source_started_at_ms,created_at,updated_at)
            SELECT ?,'guest_marker',?,?,?,?, 'erasing',1,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ${MARKER} WHERE tenant_id=? AND erasure_kind='guest_marker' AND (user_id=? OR account_id=?))`,
            params: [
              receipt.tenantId,
              receipt.userId,
              receipt.userId,
              receipt.accountId,
              receipt.accountRouteGeneration,
              receipt.operationId,
              receipt.boundaryId,
              receipt.sourceStartedAtMs,
              receipt.sourceStartedAtMs,
              receipt.sourceStartedAtMs,
              receipt.tenantId,
              receipt.userId,
              receipt.accountId,
            ],
          },
          {
            sql: `UPDATE account_pii_records
                     SET lifecycle_state = 'erasing',
                         version = version + 1,
                         updated_at = ?
                   WHERE tenant_id = ?
                     AND account_id = ?
                     AND lifecycle_state = 'active'`,
            params: [receipt.sourceStartedAtMs, receipt.tenantId, receipt.accountId],
          },
        ]);
      } catch (error) {
        const committed = await getCaptured(receipt);
        if (committed) return committed;
        throw error;
      }
      const committed = await getCaptured(receipt);
      if (!committed) return rejected('start_unconfirmed');
      return committed;
    },
    async listPage(
      input: GuestErasureSourceReceipt,
      request: GuestPiiKeyPageRequest
    ): Promise<GuestPiiKeyPage> {
      const receipt = await scope(input);
      await requireErasing(receipt);
      if (!profile.includes(request.table)) return rejected('table_unsupported');
      const limit = integer(request.limit ?? GUEST_PII_ERASURE_PAGE_SIZE);
      if (limit > GUEST_PII_ERASURE_PAGE_SIZE) return rejected('page_budget_exceeded');
      const cursor =
        request.cursor === undefined || request.cursor === null ? null : id(request.cursor);
      const owner = ownerWhere(request.table, receipt);
      const highWater =
        request.highWater === undefined
          ? ((
              await database.queryOne<{ high_water: string | null }>(
                `SELECT MAX(source.${PK[request.table]}) AS high_water FROM ${request.table} source WHERE ${owner.sql}`,
                owner.params,
                PRIMARY
              )
            )?.high_water ?? null)
          : request.highWater === null
            ? null
            : id(request.highWater);
      if (highWater === null) {
        await requireErasing(receipt);
        return { keys: [], nextCursor: null, highWater: null };
      }
      if (cursor !== null && cursor > highWater) return rejected('cursor_invalid');
      const guard = markerWhere(receipt);
      const rows = await database.query<{ id: string }>(
        `SELECT source.${PK[request.table]} AS id FROM ${request.table} source WHERE ${owner.sql}
        AND source.${PK[request.table]}<=? ${cursor === null ? '' : `AND source.${PK[request.table]}>?`}
        AND EXISTS(SELECT 1 FROM ${MARKER} WHERE ${guard.sql}) ORDER BY source.${PK[request.table]} LIMIT ?`,
        [
          ...owner.params,
          highWater,
          ...(cursor === null ? [] : [cursor]),
          ...guard.params,
          limit + 1,
        ],
        PRIMARY
      );
      await requireErasing(receipt);
      const keys = rows.slice(0, limit).map((row) => id(row.id));
      return {
        keys,
        nextCursor: rows.length > limit ? (keys.at(-1) ?? rejected('page_unconfirmed')) : null,
        highWater,
      };
    },
    async drainPage(input: GuestErasureDrainReceipt, page: GuestPiiErasurePage) {
      if (input.preparedComplete !== true) return rejected('capture_unconfirmed');
      const receipt = await scope(input);
      const revision = integer(page.expectedRevision);
      await requireErasing(receipt, revision);
      if (!profile.includes(page.table)) return rejected('table_unsupported');
      const keys = [...page.keys].map((key) => id(key));
      if (
        !keys.length ||
        keys.length > GUEST_PII_ERASURE_PAGE_SIZE ||
        new Set(keys).size !== keys.length
      )
        return rejected('page_budget_exceeded');
      const where = markerWhere(receipt, revision);
      const owner = ownerWhere(page.table, receipt);
      const placeholders = keys.map(() => '?').join(',');
      const permit = JSON.stringify(keys);
      const isSelfTable = page.table === 'pii_erasure_tombstones';
      const preCheckExtra = isSelfTable ? " AND source.erasure_kind='anonymization_map'" : '';
      await checkedBatch(database, [
        sqlGuard(
          `EXISTS(SELECT 1 FROM ${MARKER} WHERE ${where.sql} AND permit_table IS NULL AND permit_keys_json IS NULL)
          AND NOT EXISTS(SELECT 1 FROM ${page.table} source WHERE source.tenant_id=?${preCheckExtra} AND source.${PK[page.table]} IN(${placeholders}) AND NOT (${owner.sql}))`,
          [...where.params, receipt.tenantId, ...keys, ...owner.params]
        ),
        {
          sql: `UPDATE ${MARKER} SET permit_table=?,permit_keys_json=?,updated_at=? WHERE ${where.sql} AND permit_table IS NULL AND permit_keys_json IS NULL`,
          params: [page.table, permit, receipt.sourceStartedAtMs, ...where.params],
        },
        effect(page.table, receipt, keys),
        sqlGuard(
          `EXISTS(SELECT 1 FROM ${MARKER} WHERE ${where.sql} AND permit_table=? AND permit_keys_json=?)
          AND NOT EXISTS(SELECT 1 FROM ${page.table} source WHERE (${owner.sql}) AND source.${PK[page.table]} IN(${placeholders}) AND NOT (${erased(page.table)}))`,
          [...where.params, page.table, permit, ...owner.params, ...keys]
        ),
        {
          sql: `UPDATE ${MARKER} SET permit_table=NULL,permit_keys_json=NULL,revision=revision+1,updated_at=? WHERE ${where.sql} AND permit_table=? AND permit_keys_json=?`,
          params: [receipt.sourceStartedAtMs, ...where.params, page.table, permit],
        },
      ]);
      const committed = await getCaptured(receipt);
      if (!committed || committed.revision !== revision + 1) return rejected('page_unconfirmed');
      return committed;
    },
    async complete(input: GuestErasureCompletionReceipt, options: { expectedRevision: number }) {
      if (input.preparedComplete !== true || input.coreCompleted !== true)
        return rejected('completion_unconfirmed');
      const receipt = await scope(input);
      const prior = await getCaptured(receipt);
      if (prior?.state === 'deleted') return prior;
      const revision = integer(options.expectedRevision);
      await requireErasing(receipt, revision);
      const where = markerWhere(receipt, revision);
      const checks: string[] = [];
      const params: unknown[] = [...where.params];
      for (const table of profile.filter((candidate) => candidate !== 'pii_erasure_tombstones')) {
        const owner = ownerWhere(table, receipt);
        checks.push(
          `NOT EXISTS(SELECT 1 FROM ${table} source WHERE ${owner.sql} AND NOT (${erased(table)}))`
        );
        params.push(...owner.params);
      }
      await checkedBatch(database, [
        sqlGuard(
          `EXISTS(SELECT 1 FROM ${MARKER} WHERE ${where.sql} AND permit_table IS NULL AND permit_keys_json IS NULL) AND ${checks.join(' AND ')}`,
          params
        ),
        {
          sql: `UPDATE ${MARKER} SET erasure_state='deleted',operation_id=NULL,boundary_id=NULL,source_started_at_ms=NULL,permit_table=NULL,permit_keys_json=NULL,revision=revision+1,updated_at=? WHERE ${where.sql} AND permit_table IS NULL AND permit_keys_json IS NULL`,
          params: [receipt.sourceStartedAtMs, ...where.params],
        },
      ]);
      const committed = await getCaptured(receipt);
      if (!committed || committed.state !== 'deleted') return rejected('completion_unconfirmed');
      return committed;
    },
  };
}

export interface GuestPiiMarkerAuthorityPage {
  markers: GuestPiiDeletedMarker[];
  nextCursor: string | null;
  epochRevision: number;
}

/** The source lease/pin authority stays with the caller and is rechecked around each bounded page. */
export async function listGuestPiiDeletionMarkers(
  database: DatabaseAdapter,
  input: {
    tenantId: string;
    afterUserId?: string | null;
    limit?: number;
    expectedEpochRevision?: number;
    authorize: () => Promise<void>;
  }
): Promise<GuestPiiMarkerAuthorityPage> {
  const tenant = id(input.tenantId);
  const cursor = input.afterUserId == null ? null : id(input.afterUserId);
  const limit = integer(input.limit ?? GUEST_PII_ERASURE_PAGE_SIZE);
  if (limit > GUEST_PII_ERASURE_PAGE_SIZE) return rejected('page_budget_exceeded');
  await input.authorize();
  await assertPhysicalSchema(database);
  const before = await epoch(database);
  if (
    input.expectedEpochRevision !== undefined &&
    before !== integer(input.expectedEpochRevision, 0)
  )
    return rejected('authority_changed');
  const held = await database.queryOne(
    `SELECT 1 FROM ${MARKER} WHERE tenant_id=? AND erasure_kind='guest_marker' AND erasure_state<>'deleted' LIMIT 1`,
    [tenant],
    PRIMARY
  );
  if (held) return rejected('authority_held');
  const rows = await database.query<Record<string, unknown>>(
    `SELECT ${SELECT_GUEST_PII_MARKER_COLUMNS_SQL} FROM ${MARKER} WHERE tenant_id=? AND erasure_kind='guest_marker' AND erasure_state='deleted' ${cursor === null ? '' : 'AND user_id>?'} ORDER BY user_id LIMIT ?`,
    [tenant, ...(cursor === null ? [] : [cursor]), limit + 1],
    PRIMARY
  );
  const markers = rows.slice(0, limit).map(normalizeGuestPiiDeletedMarker);
  const after = await epoch(database);
  await input.authorize();
  if (after !== before) return rejected('authority_changed');
  return {
    markers,
    nextCursor:
      rows.length > limit ? (markers.at(-1) ?? rejected('page_unconfirmed')).user_id : null,
    epochRevision: after,
  };
}
