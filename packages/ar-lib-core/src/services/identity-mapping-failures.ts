import type { DatabaseAdapter } from '../db/adapter';
import type { Env } from '../types/env';
import { IDENTITY_MAPPING_SET_ID_MAX_LENGTH } from '../types/settings/identity-mapping';
import { requireDedicatedAdminDatabaseAdapter } from './admin-database-adapter';
import type { IdentityMappingTier } from './identity-mapping-set-binding';

/** Only configuration identifiers and fixed codes: never an Error, selector or claim value. */
export interface IdentityMappingFailureContext {
  code?: string;
  tier?: IdentityMappingTier;
  setId?: string;
}

export interface IdentityMappingFailureRow {
  id: string;
  tenant_id: string;
  client_id: string;
  code: string;
  tier: IdentityMappingTier | null;
  set_id: string | null;
  first_at: number;
  last_at: number;
  count: number;
}

/** Kept explicit so an exception message or an unexpected code cannot become stored data. */
const FAILURE_CODES: ReadonlySet<string> = new Set([
  'default_setting_invalid',
  'client_selector_invalid',
  'settings_unreadable',
  'set_missing',
  'set_inactive',
  'destination_profile_invalid',
  'admin_database_unavailable',
  'policy.invalid_destination_profile_binding',
  'policy.identity_mapping_failed',
  'policy.missing_destination_subject',
  'policy.persistent_identifier_unavailable',
  'policy.persistent_identifier_secret_missing',
  'policy.identity_mapping_reserved_subject',
  'policy.missing_identity_mapping_binding',
  'policy.invalid_default_identity_mapping',
  'policy.invalid_client_identity_mapping',
]);

function code(value: unknown): string {
  return typeof value === 'string' && FAILURE_CODES.has(value) ? value : 'mapping_failed';
}

function tier(value: unknown): IdentityMappingTier | null {
  return value === 'client' || value === 'tenant_default' || value === 'platform_default'
    ? value
    : null;
}

function setId(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length <= IDENTITY_MAPPING_SET_ID_MAX_LENGTH &&
    value.toLowerCase() !== 'none' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(value)
    ? value
    : null;
}

function validIdentifier(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    value === value.trim() &&
    [...value].every(
      (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127
    )
  );
}

export interface RecordIdentityMappingFailureInput {
  tenantId: string;
  clientId: string;
  code: string;
  tier?: IdentityMappingTier;
  setId?: string;
  /** Unix milliseconds. A clock rollback updates first/last without losing the count. */
  now?: number;
}

/** One SQL statement counts exactly one observed failure for the canonical nullable tuple. */
export async function recordIdentityMappingFailure(
  adapter: Pick<DatabaseAdapter, 'execute'>,
  input: RecordIdentityMappingFailureInput
): Promise<void> {
  const now = input.now ?? Date.now();
  if (
    !validIdentifier(input.tenantId, 128) ||
    !validIdentifier(input.clientId, 256) ||
    !Number.isSafeInteger(now) ||
    now < 0
  )
    throw new Error('identity_mapping_failure_invalid');
  const failure = { code: code(input.code), tier: tier(input.tier), setId: setId(input.setId) };
  // JSON preserves tuple boundaries and nulls, unlike delimiter concatenation or NULL UNIQUE keys.
  const canonical = JSON.stringify([
    input.tenantId,
    input.clientId,
    failure.code,
    failure.tier,
    failure.setId,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const id = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const result = await adapter.execute(
    `INSERT INTO identity_mapping_reviews
       (tenant_id,item_kind,id,status,client_id,failure_code,mapping_tier,mapping_set_id,occurrence_count,first_at,last_at,payload_json,created_at,updated_at)
     VALUES (?,'failure_aggregate',?,'open',?,?,?,?,1,?,?,'{}',?,?)
     ON CONFLICT(tenant_id,item_kind,id) DO UPDATE SET
       first_at=CASE WHEN identity_mapping_reviews.first_at <= excluded.first_at THEN identity_mapping_reviews.first_at ELSE excluded.first_at END,
       last_at=CASE WHEN identity_mapping_reviews.last_at >= excluded.last_at THEN identity_mapping_reviews.last_at ELSE excluded.last_at END,
       occurrence_count=identity_mapping_reviews.occurrence_count+1,
       updated_at=CASE WHEN identity_mapping_reviews.updated_at >= excluded.updated_at THEN identity_mapping_reviews.updated_at ELSE excluded.updated_at END
     WHERE identity_mapping_reviews.client_id=excluded.client_id
       AND identity_mapping_reviews.failure_code=excluded.failure_code
       AND (identity_mapping_reviews.mapping_tier=excluded.mapping_tier OR (identity_mapping_reviews.mapping_tier IS NULL AND excluded.mapping_tier IS NULL))
       AND (identity_mapping_reviews.mapping_set_id=excluded.mapping_set_id OR (identity_mapping_reviews.mapping_set_id IS NULL AND excluded.mapping_set_id IS NULL))`,
    [
      input.tenantId,
      id,
      input.clientId,
      failure.code,
      failure.tier,
      failure.setId,
      now,
      now,
      now,
      now,
    ]
  );
  if (!result.success || result.rowsAffected !== 1)
    throw new Error('identity_mapping_failure_unavailable');
}

/**
 * Best-effort telemetry only. Without a request lifetime there is no detached database work. The
 * count is written through `IDENTITY_MAPPING_REVIEW_WRITE_PORTS` where the runtime has it, else to
 * DB_ADMIN.
 */
export function scheduleIdentityMappingFailure(input: {
  env: Partial<Pick<Env, 'DB_ADMIN' | 'IDENTITY_MAPPING_REVIEW_WRITE_PORTS'>>;
  tenantId: string;
  clientId: string;
  failure: IdentityMappingFailureContext;
  /** Obtain through getWaitUntilFromContext so the request context remains bound. */
  waitUntil?: (promise: Promise<unknown>) => void;
}): void {
  try {
    if (!input.waitUntil) return;
    const observed = {
      tenantId: input.tenantId,
      clientId: input.clientId,
      code: code(input.failure.code),
      tier: tier(input.failure.tier) ?? undefined,
      setId: setId(input.failure.setId) ?? undefined,
      now: Date.now(),
    };
    let registered = false;
    const work = Promise.resolve()
      .then(() => {
        if (!registered) return;
        const ports = input.env.IDENTITY_MAPPING_REVIEW_WRITE_PORTS;
        if (ports) return ports.recordFailure(observed);
        return recordIdentityMappingFailure(
          requireDedicatedAdminDatabaseAdapter(input.env, 'identity-mapping-failures'),
          observed
        );
      })
      .catch(() => {
        // Do not log the database exception: it may carry row values or binding details.
      });
    input.waitUntil(work);
    registered = true;
  } catch {
    // Reading bindings or registering after-response work must never replace the issue response.
  }
}
