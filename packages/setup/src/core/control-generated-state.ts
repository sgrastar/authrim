import type { AuthrimLock, ControlKeyState } from './lock.js';
import { queryD1Rows } from './cloudflare.js';
import { isControlGeneratedDatabaseBinding } from './tenant-database.js';
import { getTenantDatabaseBindingPrefix } from '@authrim/ar-lib-core/services/tenant-database-naming';

const SAFE_ENVIRONMENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_DATABASE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const SAFE_DATABASE_ID = /^[a-fA-F0-9-]{16,64}$/u;
const SAFE_KEY_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const HEX_DIGEST = /^[a-f0-9]{64}$/u;

interface ControlGeneratedD1Row extends Record<string, unknown> {
  binding_name: unknown;
  deterministic_name: unknown;
  provider_resource_id: unknown;
  observed_state: unknown;
  provisioning_state: unknown;
}

interface ControlGeneratedKeyRow extends Record<string, unknown> {
  row_kind: unknown;
  key_purpose: unknown;
  slot: unknown;
  key_id: unknown;
  fingerprint: unknown;
  key_state: unknown;
  state_revision?: unknown;
  payload_json?: unknown;
  generation: unknown;
  previous_slot: unknown;
  previous_key_id: unknown;
  previous_fingerprint: unknown;
  previous_generation: unknown;
  updated_at: unknown;
}

export interface ControlGeneratedD1Binding {
  binding: string;
  name: string;
  id: string;
}

type SigningKeyState = ControlKeyState['runtimeRegistry'];

export interface ControlStagedSigningKey {
  purpose: 'runtime_registry' | 'smoke_rpc';
  slot: 'A' | 'B';
  keyId: string;
  fingerprint: string;
  updatedAt: number;
}

function requiredPositiveInteger(value: unknown, code: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(code);
  return value as number;
}

function requiredKeyId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_KEY_ID.test(value)) throw new Error(code);
  return value;
}

function requiredFingerprint(value: unknown, code: string): string {
  if (typeof value !== 'string' || !HEX_DIGEST.test(value)) throw new Error(code);
  return value;
}

function requiredSlot(value: unknown, code: string): 'A' | 'B' {
  if (typeof value === 'string') {
    const upper = value.toUpperCase();
    if (upper === 'A' || upper === 'B') return upper;
  }
  throw new Error(code);
}

function isPreviousSigningState(value: unknown): boolean {
  return value === 'retiring' || value === 'previous';
}

function parseSigningKeyState(
  rows: readonly ControlGeneratedKeyRow[],
  purpose: 'runtime_registry' | 'smoke_rpc'
): SigningKeyState {
  const purposeRows = rows.filter(
    (row) => row.row_kind === 'signing' && row.key_purpose === purpose
  );
  const activeRows = purposeRows.filter((row) => row.key_state === 'active');
  const previousRows = purposeRows.filter((row) => isPreviousSigningState(row.key_state));
  if (activeRows.length !== 1 || previousRows.length > 1 || purposeRows.length === 0) {
    throw new Error(`control_generated_${purpose}_key_state_incomplete`);
  }
  if (
    purposeRows.some((row) => row.key_state !== 'active' && !isPreviousSigningState(row.key_state))
  ) {
    throw new Error(`control_generated_${purpose}_key_state_invalid`);
  }
  const active = activeRows[0];
  const previous = previousRows[0];
  const result: SigningKeyState = {
    activeSlot: requiredSlot(active.slot, `control_generated_${purpose}_active_slot_invalid`),
    activeKeyId: requiredKeyId(active.key_id, `control_generated_${purpose}_active_key_invalid`),
    activeFingerprint: requiredFingerprint(
      active.fingerprint,
      `control_generated_${purpose}_active_fingerprint_invalid`
    ),
    updatedAt: Math.max(
      ...purposeRows.map((row) =>
        requiredPositiveInteger(row.updated_at, `control_generated_${purpose}_updated_at_invalid`)
      )
    ),
  };
  if (previous) {
    result.previousSlot = requiredSlot(
      previous.slot,
      `control_generated_${purpose}_previous_slot_invalid`
    );
    result.previousKeyId = requiredKeyId(
      previous.key_id,
      `control_generated_${purpose}_previous_key_invalid`
    );
    result.previousFingerprint = requiredFingerprint(
      previous.fingerprint,
      `control_generated_${purpose}_previous_fingerprint_invalid`
    );
    if (
      result.previousSlot === result.activeSlot ||
      result.previousKeyId === result.activeKeyId ||
      result.previousFingerprint === result.activeFingerprint
    ) {
      throw new Error(`control_generated_${purpose}_key_state_conflict`);
    }
  }
  return result;
}

function parseLookupHmacKeyState(row: ControlGeneratedKeyRow): ControlKeyState['lookupHmac'] {
  if (row.row_kind !== 'lookup_hmac' || row.key_purpose !== 'lookup_hmac') {
    throw new Error('control_generated_lookup_hmac_key_state_invalid');
  }
  let stateRevisionValue: unknown = row.state_revision;
  if (
    (stateRevisionValue === undefined || stateRevisionValue === null) &&
    typeof row.payload_json === 'string'
  ) {
    try {
      const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
      stateRevisionValue = parsed.stateRevision ?? parsed.state_revision ?? 1;
    } catch {
      throw new Error('control_generated_lookup_hmac_revision_invalid');
    }
  }
  const result: ControlKeyState['lookupHmac'] = {
    stateRevision: requiredPositiveInteger(
      stateRevisionValue,
      'control_generated_lookup_hmac_revision_invalid'
    ),
    activeGeneration: requiredPositiveInteger(
      row.generation,
      'control_generated_lookup_hmac_generation_invalid'
    ),
    activeSlot: requiredSlot(row.slot, 'control_generated_lookup_hmac_active_slot_invalid'),
    activeKeyId: requiredKeyId(row.key_id, 'control_generated_lookup_hmac_active_key_invalid'),
    activeFingerprint: requiredFingerprint(
      row.fingerprint,
      'control_generated_lookup_hmac_active_fingerprint_invalid'
    ),
    updatedAt: requiredPositiveInteger(
      row.updated_at,
      'control_generated_lookup_hmac_updated_at_invalid'
    ),
  };
  const previousValues = [
    row.previous_slot,
    row.previous_key_id,
    row.previous_fingerprint,
    row.previous_generation,
  ];
  if (previousValues.some((value) => value !== null)) {
    if (previousValues.some((value) => value === null)) {
      throw new Error('control_generated_lookup_hmac_previous_key_incomplete');
    }
    result.previousSlot = requiredSlot(
      row.previous_slot,
      'control_generated_lookup_hmac_previous_slot_invalid'
    );
    result.previousKeyId = requiredKeyId(
      row.previous_key_id,
      'control_generated_lookup_hmac_previous_key_invalid'
    );
    result.previousFingerprint = requiredFingerprint(
      row.previous_fingerprint,
      'control_generated_lookup_hmac_previous_fingerprint_invalid'
    );
    result.previousGeneration = requiredPositiveInteger(
      row.previous_generation,
      'control_generated_lookup_hmac_previous_generation_invalid'
    );
    if (
      result.previousSlot === result.activeSlot ||
      result.previousKeyId === result.activeKeyId ||
      result.previousFingerprint === result.activeFingerprint ||
      result.previousGeneration >= result.activeGeneration
    ) {
      throw new Error('control_generated_lookup_hmac_key_state_conflict');
    }
  }
  return result;
}

function parseControlGeneratedKeyRows(
  rows: readonly ControlGeneratedKeyRow[]
): ControlKeyState | undefined {
  if (rows.length === 0) return undefined;
  const lookupRows = rows.filter((row) => row.row_kind === 'lookup_hmac');
  if (
    lookupRows.length !== 1 ||
    rows.some((row) => row.row_kind !== 'signing' && row.row_kind !== 'lookup_hmac')
  ) {
    throw new Error('control_generated_key_state_incomplete');
  }
  return {
    runtimeRegistry: parseSigningKeyState(rows, 'runtime_registry'),
    smokeRpc: parseSigningKeyState(rows, 'smoke_rpc'),
    lookupHmac: parseLookupHmacKeyState(lookupRows[0]),
  };
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/**
 * provisioning_state values (control_desired_resources CHECK, migrations/control/d1/
 * 001_0_5_0_control_baseline.sql) that mean "the shard D1 is not created yet": 'requested' is the
 * default at insert and 'creating' is set by ar-control's create_d1 step; 'ready' is only set
 * after the D1 exists and its migrations ran. Such a binding is not on any deployed Worker yet
 * (reconcile_worker_bindings attaches it later), so it is left out rather than failing the update.
 */
const PRE_CREATION_PROVISIONING_STATES = ['requested', 'creating'];

export interface ControlGeneratedD1Result {
  bindings: ControlGeneratedD1Binding[];
  /** Binding names skipped because their shard D1 is still being created. */
  pending: string[];
}

function parseControlGeneratedD1Rows(
  rows: readonly ControlGeneratedD1Row[]
): ControlGeneratedD1Result {
  const bindings = new Map<string, ControlGeneratedD1Binding>();
  const pending = new Set<string>();
  for (const row of rows) {
    if (
      typeof row.binding_name !== 'string' ||
      !isControlGeneratedDatabaseBinding(row.binding_name)
    ) {
      throw new Error('control_generated_d1_invalid_binding');
    }
    if (
      typeof row.deterministic_name !== 'string' ||
      !SAFE_DATABASE_NAME.test(row.deterministic_name)
    ) {
      throw new Error(`control_generated_d1_invalid_name:${row.binding_name}`);
    }
    if (
      (row.observed_state === null || row.observed_state === undefined) &&
      (row.provider_resource_id === null || row.provider_resource_id === undefined) &&
      PRE_CREATION_PROVISIONING_STATES.includes(String(row.provisioning_state))
    ) {
      pending.add(row.binding_name);
      continue;
    }
    if (
      row.observed_state !== 'present' ||
      typeof row.provider_resource_id !== 'string' ||
      !SAFE_DATABASE_ID.test(row.provider_resource_id)
    ) {
      throw new Error(`control_generated_d1_binding_not_ready:${row.binding_name}`);
    }
    if (!['ready', 'active'].includes(String(row.provisioning_state))) {
      throw new Error(`control_generated_d1_invalid_state:${row.binding_name}`);
    }
    const binding = {
      binding: row.binding_name,
      name: row.deterministic_name,
      id: row.provider_resource_id,
    };
    const previous = bindings.get(binding.binding);
    if (previous && (previous.name !== binding.name || previous.id !== binding.id)) {
      throw new Error(`control_generated_d1_binding_conflict:${binding.binding}`);
    }
    bindings.set(binding.binding, binding);
  }
  for (const name of pending) {
    // A binding that has a ready row elsewhere is not pending; never hide a real conflict.
    if (bindings.has(name)) pending.delete(name);
  }
  return {
    bindings: [...bindings.values()].sort((left, right) =>
      left.binding.localeCompare(right.binding)
    ),
    pending: [...pending].sort(),
  };
}

export async function loadControlGeneratedD1Bindings(input: {
  controlDatabaseName: string;
  environmentId: string;
  query?: typeof queryD1Rows;
}): Promise<ControlGeneratedD1Result> {
  if (!input.controlDatabaseName.trim()) throw new Error('control_database_name_required');
  if (!SAFE_ENVIRONMENT_ID.test(input.environmentId)) {
    throw new Error('invalid_control_generated_environment_id');
  }
  const envSql = sqlString(input.environmentId);
  const likePrefixSql = sqlString(
    `${escapeLike(`${getTenantDatabaseBindingPrefix(input.environmentId)}_`)}%`
  );
  const query = input.query ?? queryD1Rows;
  const rows = await query<ControlGeneratedD1Row>(
    input.controlDatabaseName,
    `WITH exported_bindings AS (
       SELECT b.environment_id, b.binding_name, b.target_identifier AS resource_id
         FROM control_service_inventory i
         JOIN control_service_bindings b
           ON b.environment_id = i.environment_id
          AND b.binding_scope = 'service'
          AND b.service_key = i.inventory_key
        WHERE i.environment_id = ${envSql}
          AND i.record_kind = 'service'
          AND i.status = 'active'
          AND b.binding_kind = 'd1'
          AND b.desired_state = 'present'
          AND b.target_identifier IS NOT NULL
       UNION ALL
       SELECT i.environment_id, s.binding_ref AS binding_name, s.desired_resource_id AS resource_id
         FROM control_service_inventory i
         JOIN control_tenant_shards s
           ON s.environment_id = i.environment_id
          AND (
            (s.data_role = 'tenant_core/default' AND i.requires_tenant_core_default = 1) OR
            (s.data_role = 'tenant_core/users' AND i.requires_tenant_core_users = 1) OR
            (s.data_role = 'tenant_pii' AND i.requires_tenant_pii = 1)
          )
        WHERE i.environment_id = ${envSql}
          AND i.record_kind = 'service'
          AND i.status = 'active'
          AND s.status <> 'retired'
       UNION ALL
       SELECT i.environment_id, l.binding_ref AS binding_name, l.desired_resource_id AS resource_id
         FROM control_service_inventory i
         JOIN control_lookup_shards l
           ON l.environment_id = i.environment_id
        WHERE i.environment_id = ${envSql}
          AND i.record_kind = 'service'
          AND i.status = 'active'
          AND i.requires_lookup = 1
          AND l.status <> 'retired'
          AND NOT EXISTS (
            SELECT 1
              FROM control_service_bindings b
             WHERE b.environment_id = i.environment_id
               AND b.binding_scope = 'service'
               AND b.service_key = i.inventory_key
               AND b.binding_name = l.binding_ref
          )
     )
     SELECT DISTINCT
       e.binding_name,
       r.deterministic_name,
       r.provider_resource_id,
       r.observed_state,
       r.provisioning_state
     FROM exported_bindings e
     JOIN control_resources r
       ON r.environment_id = e.environment_id
      AND r.resource_id = e.resource_id
      AND r.resource_class = 'managed'
      AND r.resource_kind = 'd1'
     WHERE e.binding_name LIKE ${likePrefixSql} ESCAPE '\\'
     ORDER BY e.binding_name`
  );
  return parseControlGeneratedD1Rows(rows);
}

export async function loadControlGeneratedKeyState(input: {
  controlDatabaseName: string;
  environmentId: string;
  query?: typeof queryD1Rows;
}): Promise<ControlKeyState | undefined> {
  if (!input.controlDatabaseName.trim()) throw new Error('control_database_name_required');
  if (!SAFE_ENVIRONMENT_ID.test(input.environmentId)) {
    throw new Error('invalid_control_generated_environment_id');
  }
  const query = input.query ?? queryD1Rows;
  const rows = await query<ControlGeneratedKeyRow>(
    input.controlDatabaseName,
    `SELECT
       'signing' AS row_kind,
       key_purpose,
       slot,
       key_id,
       key_fingerprint AS fingerprint,
       state AS key_state,
       payload_json,
       NULL AS generation,
       NULL AS previous_slot,
       NULL AS previous_key_id,
       NULL AS previous_fingerprint,
       NULL AS previous_generation,
       updated_at
     FROM control_key_states
     WHERE environment_id = ${sqlString(input.environmentId)}
       AND record_kind = 'signing_key'
       AND state IN ('active', 'retiring')
     UNION ALL
     SELECT
       'lookup_hmac' AS row_kind,
       'lookup_hmac' AS key_purpose,
       slot,
       key_id,
       key_fingerprint AS fingerprint,
       state AS key_state,
       payload_json,
       key_generation AS generation,
       secondary_slot AS previous_slot,
       secondary_key_id AS previous_key_id,
       secondary_key_fingerprint AS previous_fingerprint,
       secondary_key_generation AS previous_generation,
       updated_at
     FROM control_key_states
     WHERE environment_id = ${sqlString(input.environmentId)}
       AND record_kind = 'lookup_hmac_state'
     ORDER BY row_kind, key_purpose, key_state, slot`
  );
  return parseControlGeneratedKeyRows(rows);
}

export async function loadControlStagedSigningKeys(input: {
  controlDatabaseName: string;
  environmentId: string;
  query?: typeof queryD1Rows;
}): Promise<ControlStagedSigningKey[]> {
  if (!input.controlDatabaseName.trim()) throw new Error('control_database_name_required');
  if (!SAFE_ENVIRONMENT_ID.test(input.environmentId)) {
    throw new Error('invalid_control_generated_environment_id');
  }
  const query = input.query ?? queryD1Rows;
  const rows = await query<ControlGeneratedKeyRow>(
    input.controlDatabaseName,
    `SELECT
       'signing' AS row_kind,
       key_purpose,
       slot,
       key_id,
       key_fingerprint AS fingerprint,
       state AS key_state,
       payload_json,
       NULL AS generation,
       NULL AS previous_slot,
       NULL AS previous_key_id,
       NULL AS previous_fingerprint,
       NULL AS previous_generation,
       updated_at
     FROM control_key_states
     WHERE environment_id = ${sqlString(input.environmentId)}
       AND record_kind = 'signing_key'
       AND state = 'staged'
     ORDER BY key_purpose, slot`
  );
  const seen = new Set<ControlStagedSigningKey['purpose']>();
  return rows.map((row) => {
    if (
      row.row_kind !== 'signing' ||
      (row.key_purpose !== 'runtime_registry' && row.key_purpose !== 'smoke_rpc') ||
      row.key_state !== 'staged' ||
      seen.has(row.key_purpose)
    ) {
      throw new Error('control_generated_staged_signing_key_invalid');
    }
    seen.add(row.key_purpose);
    return {
      purpose: row.key_purpose,
      slot: requiredSlot(row.slot, 'control_generated_staged_signing_slot_invalid'),
      keyId: requiredKeyId(row.key_id, 'control_generated_staged_signing_key_invalid'),
      fingerprint: requiredFingerprint(
        row.fingerprint,
        'control_generated_staged_signing_fingerprint_invalid'
      ),
      updatedAt: requiredPositiveInteger(
        row.updated_at,
        'control_generated_staged_signing_updated_at_invalid'
      ),
    };
  });
}

function canonicalState(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalState);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalState(child)])
    );
  }
  return value;
}

function sameState(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalState(left)) === JSON.stringify(canonicalState(right));
}

export function projectControlGeneratedKeyState(
  lock: AuthrimLock,
  keyState: ControlKeyState | undefined
): { lock: AuthrimLock; changed: boolean } {
  if (!keyState) return { lock, changed: false };
  const previous = lock.controlKeyState;
  if (previous) {
    for (const purpose of ['runtimeRegistry', 'smokeRpc'] as const) {
      if (keyState[purpose].updatedAt < previous[purpose].updatedAt) {
        throw new Error(`control_generated_${purpose}_key_state_stale`);
      }
      if (
        keyState[purpose].updatedAt === previous[purpose].updatedAt &&
        !sameState(keyState[purpose], previous[purpose])
      ) {
        throw new Error(`control_generated_${purpose}_key_state_conflict`);
      }
    }
    if (
      keyState.lookupHmac.stateRevision < previous.lookupHmac.stateRevision ||
      keyState.lookupHmac.updatedAt < previous.lookupHmac.updatedAt
    ) {
      throw new Error('control_generated_lookupHmac_key_state_stale');
    }
    if (
      keyState.lookupHmac.stateRevision === previous.lookupHmac.stateRevision &&
      !sameState(keyState.lookupHmac, previous.lookupHmac)
    ) {
      throw new Error('control_generated_lookupHmac_key_state_conflict');
    }
  }
  const changed = !sameState(previous, keyState);
  return {
    lock: changed ? { ...lock, controlKeyState: keyState } : lock,
    changed,
  };
}

export function projectControlGeneratedD1Bindings(
  lock: AuthrimLock,
  bindings: readonly ControlGeneratedD1Binding[]
): { lock: AuthrimLock; added: string[]; removed: string[]; changed: string[] } {
  const nextD1 = Object.fromEntries(
    Object.entries(lock.d1).filter(([binding]) => !isControlGeneratedDatabaseBinding(binding))
  );
  const previousTenantBindings = new Set(
    Object.keys(lock.d1).filter((binding) => isControlGeneratedDatabaseBinding(binding))
  );
  const added: string[] = [];
  const changed: string[] = [];
  for (const binding of bindings) {
    if (!isControlGeneratedDatabaseBinding(binding.binding)) {
      throw new Error('control_generated_d1_invalid_binding');
    }
    const previous = lock.d1[binding.binding];
    if (!previous) added.push(binding.binding);
    else if (previous.id !== binding.id || previous.name !== binding.name) {
      throw new Error(`control_generated_d1_binding_retarget_requires_approval:${binding.binding}`);
    }
    nextD1[binding.binding] = { id: binding.id, name: binding.name };
    previousTenantBindings.delete(binding.binding);
  }
  const removed = [...previousTenantBindings].sort();
  if (removed.length > 0) {
    throw new Error(`control_generated_d1_binding_removal_requires_approval:${removed[0]}`);
  }
  return {
    lock: { ...lock, d1: nextD1 },
    added: added.sort(),
    removed,
    changed: changed.sort(),
  };
}

/**
 * Control's current Lookup HMAC key state, read fresh for a deploy (which slots the Workers that
 * resolve accounts must hold, and their fingerprints). Undefined only before Control exists (an
 * initial deployment, when no key state is published yet); once Control exists, a missing state
 * is an error rather than "either slot".
 */
export async function resolveDeployLookupHmacState(input: {
  lock: AuthrimLock;
  environmentId: string;
  query?: typeof queryD1Rows;
}): Promise<ControlKeyState['lookupHmac'] | undefined> {
  if (!input.lock.workers?.['ar-control']) return undefined;
  const controlDatabaseId = input.lock.d1.CONTROL_DB?.id;
  if (!controlDatabaseId) throw new Error('control_database_id_required');
  const keyState = await loadControlGeneratedKeyState({
    controlDatabaseName: controlDatabaseId,
    environmentId: input.environmentId,
    query: input.query,
  });
  if (!keyState) throw new Error('control_generated_key_state_missing');
  return keyState.lookupHmac;
}

export async function refreshLockFromControlGeneratedState(input: {
  lock: AuthrimLock;
  environmentId: string;
  query?: typeof queryD1Rows;
}): Promise<{
  lock: AuthrimLock;
  added: string[];
  removed: string[];
  changed: string[];
  keyStateChanged: boolean;
  pending: string[];
}> {
  const controlDatabaseId = input.lock.d1.CONTROL_DB?.id;
  if (!controlDatabaseId) throw new Error('control_database_id_required');
  const { bindings, pending } = await loadControlGeneratedD1Bindings({
    controlDatabaseName: controlDatabaseId,
    environmentId: input.environmentId,
    query: input.query,
  });
  const projected = projectControlGeneratedD1Bindings(input.lock, bindings);
  const keyState = await loadControlGeneratedKeyState({
    controlDatabaseName: controlDatabaseId,
    environmentId: input.environmentId,
    query: input.query,
  });
  const keyProjection = projectControlGeneratedKeyState(projected.lock, keyState);
  return {
    ...projected,
    lock: keyProjection.lock,
    keyStateChanged: keyProjection.changed,
    pending,
  };
}
