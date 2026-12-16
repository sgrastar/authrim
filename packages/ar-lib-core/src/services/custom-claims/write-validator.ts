import { withGroupInputWrite } from '../dynamic-groups/write-boundary';
import type { KVNamespace } from '@cloudflare/workers-types';
import type { DatabaseSource } from '../../db';
import { ensureDatabaseAdapter, ensureOptionalDatabaseAdapter } from '../../db';
import {
  AccountPiiRecordVersionMissError,
  mutateAccountPiiRecord,
  serializeAccountWebhookSnapshots,
} from '../../repositories/pii/account-pii-record';
import { CanonicalAccountRemovedError } from '../../repositories/identity/account-removed-error';
import type {
  ExistingUserUpdateCopyFence,
  ExistingUserUpdateCopyStep,
} from '../../repositories/identity/existing-user-update';
import {
  ACCOUNT_UPDATED_SNAPSHOT_SLOT,
  ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
  buildPiiAccountWebhookOutboxInsert,
} from '../account-webhook-snapshots';
import type { CustomClaimSchema } from './resolver';
import { SchemaLoader } from './schema-loader';
import { UserCustomDataFetcher } from './data-fetcher';
import {
  CustomFieldAccountRemovedError,
  CustomFieldWriteFencedError,
  mutateUserCustomFields,
  type StoredCustomFieldEntry,
} from './non-pii-storage';

export interface ValidateCustomClaimWriteParams {
  db: DatabaseSource;
  dbPii?: DatabaseSource | null;
  /** Validate a not-yet-routed account whose provisioning contract guarantees a PII shard. */
  piiStorageAvailable?: boolean;
  schemaDb?: DatabaseSource;
  cache?: KVNamespace | null;
  tenantId: string;
  userId?: string;
  submitted: Record<string, unknown> | undefined;
  requireCompleteRecord?: boolean;
  mergeExistingValues?: boolean;
  deleteMissingFields?: boolean;
}

export interface ValidatedCustomClaimWriteResult {
  ok: true;
  schemas: CustomClaimSchema[];
  nonPiiValues: Record<string, string>;
  piiValues: Record<string, string>;
  nonPiiKeysToDelete: string[];
  piiKeysToDelete: string[];
}

export interface InvalidCustomClaimWriteResult {
  ok: false;
  error: string;
  missingRequiredFields?: MissingRequiredCustomClaim[];
}

export type CustomClaimWriteValidationResult =
  | ValidatedCustomClaimWriteResult
  | InvalidCustomClaimWriteResult;

export interface PersistCustomClaimWriteParams {
  db: DatabaseSource;
  dbPii?: DatabaseSource | null;
  schemaDb?: DatabaseSource;
  tenantId: string;
  userId: string;
  validation: ValidatedCustomClaimWriteResult;
  /** Run under the admin profile update's lease (customClaimCopyStep). */
  fence?: ExistingUserUpdateCopyFence;
}

export interface MissingRequiredCustomClaim {
  fieldKey: string;
  label: string;
  fieldType: string;
}

export interface GetMissingRequiredCustomClaimsParams {
  db: DatabaseSource;
  dbPii?: DatabaseSource | null;
  schemaDb?: DatabaseSource;
  cache?: KVNamespace | null;
  tenantId: string;
  userId: string;
}

function isBlank(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string') return false;
  if (value.trim() === '') return true;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

function getRequiredFieldError(label: string): string {
  return `${label} is required`;
}

function getSchemaLabel(schema: CustomClaimSchema): string {
  return schema.display_label || schema.field_key;
}

function toMissingRequiredCustomClaim(schema: CustomClaimSchema): MissingRequiredCustomClaim {
  return {
    fieldKey: schema.field_key,
    label: getSchemaLabel(schema),
    fieldType: schema.field_type,
  };
}

export function collectMissingRequiredCustomClaims(
  schemas: CustomClaimSchema[],
  values: Map<string, string>
): MissingRequiredCustomClaim[] {
  return schemas
    .filter((schema) => schema.is_required === 1)
    .filter((schema) => isBlank(values.get(schema.field_key)))
    .map(toMissingRequiredCustomClaim);
}

function parseValidationRules(raw: string | null): Record<string, unknown> {
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed validation_rules that may already exist in storage.
  }

  return {};
}

function validateScalarValue(
  schema: CustomClaimSchema,
  rawValue: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  const label = getSchemaLabel(schema);
  const rules = parseValidationRules(schema.validation_rules);

  if (schema.field_type === 'boolean') {
    if (typeof rawValue === 'boolean') {
      return { ok: true, value: rawValue ? 'true' : 'false' };
    }

    if (rawValue === 'true' || rawValue === 'false') {
      return { ok: true, value: rawValue };
    }

    return { ok: false, error: `${label} must be true or false` };
  }

  const stringValue = String(rawValue);
  const trimmedValue = stringValue.trim();

  switch (schema.field_type) {
    case 'number': {
      const numberValue = Number(trimmedValue);
      if (!Number.isFinite(numberValue)) {
        return { ok: false, error: `${label} must be a valid number` };
      }
      if (typeof rules.min === 'number' && numberValue < rules.min) {
        return { ok: false, error: `${label} must be at least ${rules.min}` };
      }
      if (typeof rules.max === 'number' && numberValue > rules.max) {
        return { ok: false, error: `${label} must be at most ${rules.max}` };
      }
      return { ok: true, value: trimmedValue };
    }
    case 'enum': {
      const enumValues = Array.isArray(rules.enum_values)
        ? rules.enum_values.filter((value): value is string => typeof value === 'string')
        : [];
      if (enumValues.length > 0 && !enumValues.includes(trimmedValue)) {
        return { ok: false, error: `${label} must be one of the configured options` };
      }
      return { ok: true, value: trimmedValue };
    }
    case 'date': {
      const timestamp = Date.parse(trimmedValue);
      if (Number.isNaN(timestamp)) {
        return { ok: false, error: `${label} must be a valid date` };
      }

      if (typeof rules.min_date === 'string') {
        const minTimestamp = Date.parse(rules.min_date);
        if (!Number.isNaN(minTimestamp) && timestamp < minTimestamp) {
          return { ok: false, error: `${label} must be on or after ${rules.min_date}` };
        }
      }

      if (typeof rules.max_date === 'string') {
        const maxTimestamp = Date.parse(rules.max_date);
        if (!Number.isNaN(maxTimestamp) && timestamp > maxTimestamp) {
          return { ok: false, error: `${label} must be on or before ${rules.max_date}` };
        }
      }

      return { ok: true, value: trimmedValue };
    }
    case 'string':
    default: {
      if (typeof rules.min_length === 'number' && trimmedValue.length < rules.min_length) {
        return { ok: false, error: `${label} must be at least ${rules.min_length} characters` };
      }
      if (typeof rules.max_length === 'number' && trimmedValue.length > rules.max_length) {
        return { ok: false, error: `${label} must be at most ${rules.max_length} characters` };
      }
      if (typeof rules.pattern === 'string') {
        try {
          if (!new RegExp(rules.pattern).test(trimmedValue)) {
            return { ok: false, error: `${label} is in an invalid format` };
          }
        } catch {
          // Ignore invalid patterns already accepted in admin settings.
        }
      }
      return { ok: true, value: stringValue };
    }
  }
}

function validateValue(
  schema: CustomClaimSchema,
  rawValue: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  if (schema.cardinality !== 'multi') {
    return validateScalarValue(schema, rawValue);
  }

  if (!Array.isArray(rawValue)) {
    return { ok: false, error: `${getSchemaLabel(schema)} must be an array` };
  }
  if (rawValue.length > 100) {
    return { ok: false, error: `${getSchemaLabel(schema)} must have at most 100 values` };
  }

  const values: string[] = [];
  const singleSchema = { ...schema, cardinality: 'single' as const };
  for (const item of rawValue) {
    if (item === null || typeof item === 'object') {
      return { ok: false, error: `${getSchemaLabel(schema)} contains an invalid value` };
    }
    const validated = validateScalarValue(singleSchema, item);
    if (!validated.ok) return validated;
    if (!values.includes(validated.value)) values.push(validated.value);
  }

  return { ok: true, value: JSON.stringify(values) };
}

async function findUnavailableSubmittedSchema(
  schemaDb: DatabaseSource,
  tenantId: string,
  fieldKeys: string[]
): Promise<{ field_key: string; display_label: string | null } | null> {
  if (fieldKeys.length === 0) return null;
  const adapter = ensureDatabaseAdapter(schemaDb, 'custom-claims-write-schema-state');
  const uniqueKeys = [...new Set(fieldKeys)];
  const chunkSize = 50;
  for (let offset = 0; offset < uniqueKeys.length; offset += chunkSize) {
    const chunk = uniqueKeys.slice(offset, offset + chunkSize);
    const row = await adapter.queryOne<{ field_key: string; display_label: string | null }>(
      `SELECT field_key, display_label
         FROM custom_claim_schemas
        WHERE tenant_id = ?
          AND field_key IN (${chunk.map(() => '?').join(', ')})
          AND operation_status <> 'active'
        LIMIT 1`,
      [tenantId, ...chunk]
    );
    if (row) return row;
  }
  return null;
}

async function assertSchemasStillWritable(
  schemaDb: DatabaseSource,
  tenantId: string,
  validation: ValidatedCustomClaimWriteResult
): Promise<void> {
  const changedKeys = [
    ...Object.keys(validation.nonPiiValues),
    ...Object.keys(validation.piiValues),
    ...validation.nonPiiKeysToDelete,
    ...validation.piiKeysToDelete,
  ];
  if (changedKeys.length === 0) return;

  const expectedSchemas = new Map(
    validation.schemas.map((schema) => [schema.field_key, schema] as const)
  );
  const uniqueKeys = [...new Set(changedKeys)];
  const adapter = ensureDatabaseAdapter(schemaDb, 'custom-claims-persist-schema-state');
  const currentSchemas = new Map<
    string,
    {
      field_key: string;
      cardinality: 'single' | 'multi';
    }
  >();
  const chunkSize = 50;
  for (let offset = 0; offset < uniqueKeys.length; offset += chunkSize) {
    const chunk = uniqueKeys.slice(offset, offset + chunkSize);
    const rows = await adapter.query<{
      field_key: string;
      cardinality: 'single' | 'multi';
    }>(
      `SELECT field_key, cardinality
         FROM custom_claim_schemas
        WHERE tenant_id = ?
          AND field_key IN (${chunk.map(() => '?').join(', ')})
	          AND is_active = 1
          AND operation_status = 'active'`,
      [tenantId, ...chunk]
    );
    for (const row of rows) currentSchemas.set(row.field_key, row);
  }
  for (const fieldKey of uniqueKeys) {
    const expected = expectedSchemas.get(fieldKey);
    const current = currentSchemas.get(fieldKey);
    if (!expected || !current || current.cardinality !== expected.cardinality) {
      throw new Error(`custom_claim_schema_changed_during_write:${fieldKey}`);
    }
  }
}

export async function validateCustomClaimWrite(
  params: ValidateCustomClaimWriteParams
): Promise<CustomClaimWriteValidationResult> {
  const {
    db,
    dbPii = null,
    piiStorageAvailable = false,
    schemaDb = db,
    tenantId,
    userId,
    submitted,
    requireCompleteRecord = true,
    mergeExistingValues = requireCompleteRecord && !!userId,
    deleteMissingFields = false,
  } = params;
  if (piiStorageAvailable && userId) {
    throw new Error('custom_claim_pii_availability_requires_unpersisted_user');
  }

  // Writes must use authoritative schema state. A cached active schema could otherwise allow a
  // value through while a cardinality change or another two-phase operation is in progress.
  const schemas = await new SchemaLoader(schemaDb, null).loadActiveSchemas(tenantId);
  const schemaMap = new Map(schemas.map((schema) => [schema.field_key, schema] as const));
  const input =
    submitted && typeof submitted === 'object' && !Array.isArray(submitted) ? submitted : {};

  const nonPiiValues: Record<string, string> = {};
  const piiValues: Record<string, string> = {};
  const nonPiiKeysToDelete: string[] = [];
  const piiKeysToDelete: string[] = [];

  const unavailableSchema = await findUnavailableSubmittedSchema(
    schemaDb,
    tenantId,
    Object.keys(input).filter((fieldKey) => !schemaMap.has(fieldKey))
  );
  if (unavailableSchema) {
    return {
      ok: false,
      error: `${unavailableSchema.display_label || unavailableSchema.field_key} is temporarily unavailable while its schema is being modified`,
    };
  }

  const mergedValues = new Map<string, string>();
  let existingValues = new Map<string, string>();

  if ((mergeExistingValues || deleteMissingFields) && userId) {
    existingValues = await new UserCustomDataFetcher(db, dbPii).fetch(tenantId, userId, schemas);
  }

  if (mergeExistingValues) {
    for (const [key, value] of existingValues.entries()) {
      mergedValues.set(key, value);
    }
  }

  if (deleteMissingFields) {
    for (const [fieldKey] of existingValues.entries()) {
      if (Object.prototype.hasOwnProperty.call(input, fieldKey)) {
        continue;
      }

      const schema = schemaMap.get(fieldKey);
      if (!schema) {
        continue;
      }

      if (schema.is_pii === 1) {
        piiKeysToDelete.push(fieldKey);
      } else {
        nonPiiKeysToDelete.push(fieldKey);
      }
    }
  }

  for (const [fieldKey, rawValue] of Object.entries(input)) {
    const schema = schemaMap.get(fieldKey);
    if (!schema) {
      continue;
    }

    const label = getSchemaLabel(schema);
    const isPii = schema.is_pii === 1;

    if (isBlank(rawValue)) {
      mergedValues.delete(fieldKey);
      if (isPii) {
        piiKeysToDelete.push(fieldKey);
      } else {
        nonPiiKeysToDelete.push(fieldKey);
      }
      continue;
    }

    if (isPii && !dbPii && !piiStorageAvailable) {
      return { ok: false, error: `${label} requires PII storage` };
    }

    const validated = validateValue(schema, rawValue);
    if (!validated.ok) {
      return validated;
    }

    mergedValues.set(fieldKey, validated.value);

    if (isPii) {
      piiValues[fieldKey] = validated.value;
    } else {
      nonPiiValues[fieldKey] = validated.value;
    }
  }

  if (requireCompleteRecord) {
    const missingRequiredFields = collectMissingRequiredCustomClaims(schemas, mergedValues);

    if (missingRequiredFields.length > 0) {
      return {
        ok: false,
        error: getRequiredFieldError(missingRequiredFields[0].label),
        missingRequiredFields,
      };
    }
  }

  return {
    ok: true,
    schemas,
    nonPiiValues,
    piiValues,
    nonPiiKeysToDelete,
    piiKeysToDelete,
  };
}

export async function getMissingRequiredCustomClaims(
  params: GetMissingRequiredCustomClaimsParams
): Promise<MissingRequiredCustomClaim[]> {
  const { db, dbPii = null, schemaDb = db, cache = null, tenantId, userId } = params;
  const schemas = await new SchemaLoader(schemaDb, cache).loadActiveSchemas(tenantId);
  const existingValues = await new UserCustomDataFetcher(db, dbPii).fetch(
    tenantId,
    userId,
    schemas
  );

  return collectMissingRequiredCustomClaims(schemas, existingValues);
}

export async function persistCustomClaimWrite(
  params: PersistCustomClaimWriteParams
): Promise<void> {
  await assertSchemasStillWritable(
    params.schemaDb ?? params.db,
    params.tenantId,
    params.validation
  );
  const v = params.validation;
  if (
    !Object.keys(v.nonPiiValues).length &&
    !Object.keys(v.piiValues).length &&
    !v.nonPiiKeysToDelete.length &&
    !v.piiKeysToDelete.length
  )
    return;
  return withGroupInputWrite(
    ensureDatabaseAdapter(params.db, 'custom-claims-write-boundary'),
    params.tenantId,
    params.userId,
    'custom-claims',
    () => persistCustomClaimWriteInternal(params)
  );
}

/**
 * The admin profile update's copy step (existing-user-update.ts): this write, run by the update
 * under its lease after its own PII write, fenced by it (the Core write gated on the lease-bearing
 * metadata text, the PII write ONE compare-and-set at the version the update left).
 *
 * `prepare` builds what is written from the state read when the step runs (under the lease, after
 * the update's own writes, the PII record at `fence.piiVersion`), never from a read made before
 * the lease: a copy built earlier could write back a value another update replaced meanwhile.
 * `null` (or a throw) from it: nothing is written. `failed` when it is known not to have been (wholly) written; a throw when that is not
 * known.
 */
export function customClaimCopyStep(
  params: Omit<PersistCustomClaimWriteParams, 'fence' | 'validation'> & {
    prepare: (
      fence: Parameters<ExistingUserUpdateCopyStep>[0]
    ) => Promise<ValidatedCustomClaimWriteResult | null>;
  }
): ExistingUserUpdateCopyStep {
  const { prepare, ...write } = params;
  return async (fence) => {
    let validation: ValidatedCustomClaimWriteResult | null;
    try {
      validation = await prepare(fence);
    } catch {
      // Nothing was written.
      return { status: 'failed' };
    }
    if (!validation) return { status: 'failed' };
    const piiChanges =
      Object.keys(validation.piiValues).length > 0 || validation.piiKeysToDelete.length > 0;
    try {
      await persistCustomClaimWrite({ ...write, validation, fence });
      return {
        status: 'applied',
        piiWritten: piiChanges,
        // The update checks this against what its U3 then did.
        phoneVerifiedCopied:
          fence.verifyPhone !== null &&
          (validation.nonPiiValues.phone_number_verified === 'true' ||
            validation.piiValues.phone_number_verified === 'true'),
      };
    } catch (error) {
      if (isDefinitiveCopyRefusal(error)) return { status: 'failed' };
      throw error;
    }
  };
}

/** Refusals that are known to leave the PII write undone (the Core write may have applied). */
function isDefinitiveCopyRefusal(error: unknown): boolean {
  if (
    error instanceof AccountPiiRecordVersionMissError ||
    error instanceof CustomFieldWriteFencedError ||
    error instanceof CustomFieldAccountRemovedError ||
    error instanceof CanonicalAccountRemovedError
  )
    return true;
  const message = error instanceof Error ? error.message : '';
  return (
    message === 'custom_field_cas_conflict' ||
    message === 'custom_field_account_not_found' ||
    message.startsWith('custom_claim_schema_changed_during_write:')
  );
}

async function persistCustomClaimWriteInternal(
  params: PersistCustomClaimWriteParams
): Promise<void> {
  const { db, dbPii = null, schemaDb = db, tenantId, userId, validation } = params;
  await assertSchemasStillWritable(schemaDb, tenantId, validation);
  const coreAdapter = ensureDatabaseAdapter(db, 'custom-claims-write-core');
  const piiAdapter = ensureOptionalDatabaseAdapter(dbPii, 'custom-claims-write-pii');
  const schemaMap = new Map(
    validation.schemas.map((schema) => [schema.field_key, schema] as const)
  );

  const nonPiiEntries: Record<string, StoredCustomFieldEntry> = {};
  for (const [fieldKey, fieldValue] of Object.entries(validation.nonPiiValues)) {
    const schema = schemaMap.get(fieldKey);
    const fieldType = schema?.field_type ?? 'string';
    nonPiiEntries[fieldKey] = { value: fieldValue, type: fieldType };
  }

  if (Object.keys(nonPiiEntries).length > 0 || validation.nonPiiKeysToDelete.length > 0) {
    await mutateUserCustomFields({
      adapter: coreAdapter,
      userId,
      tenantId,
      set: nonPiiEntries,
      remove: validation.nonPiiKeysToDelete,
      ...(params.fence ? { leaseFence: params.fence.ownsLease } : {}),
    });
  }

  const hasPiiChanges =
    Object.keys(validation.piiValues).length > 0 || validation.piiKeysToDelete.length > 0;
  if (!hasPiiChanges) {
    return;
  }

  if (!piiAdapter) {
    throw new Error('PII storage is not available');
  }

  const now = Date.now();
  // Read only the classification needed by the notification before committing PII. A routing
  // failure must not leave an acknowledged PII write without its durable notification.
  const account = await coreAdapter.queryOne<{
    id?: string;
    primary_subject_id?: string | null;
    registration_state: 'guest' | 'registered';
  }>(
    `SELECT id, primary_subject_id, registration_state FROM identity_accounts
     WHERE tenant_id = ? AND user_id = ? AND account_type = 'user'
       AND directory_publication_state = 'active' AND lifecycle_state NOT IN ('deleted', 'deleting')`,
    [tenantId, userId],
    { consistencyClass: 'primary_required' }
  );

  await mutateAccountPiiRecord(piiAdapter, {
    tenantId,
    userId,
    accountId: account?.id,
    subjectId: account?.primary_subject_id,
    setCustomAttributes: validation.piiValues,
    removeCustomAttributeKeys: validation.piiKeysToDelete,
    now,
    ...(params.fence ? { expectedVersion: params.fence.piiVersion } : {}),
    extraBatchStatements: ({ now: commitNow, nextWebhookSnapshots, rowAccountId }) => {
      if (!account) return { statements: [] };
      const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
      // One replaceable slot per account for this event class, overwritten by every write, so the
      // document does not grow. It carries no e-mail: prune and delivery never select it. The
      // outbox row is gated on the exact snapshot text this attempt's CAS writes (it holds this
      // attempt's random event id), so a lost CAS leaves no event behind.
      const webhookSnapshots = {
        ...nextWebhookSnapshots,
        [ACCOUNT_UPDATED_SNAPSHOT_SLOT]: {
          account_id: rowAccountId,
          event_type: 'account.updated',
          registration_state: account.registration_state,
          email_before_json: null,
          email_after_json: null,
          created_at: commitNow,
          expires_at: commitNow + ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
          event_id: eventId,
        },
      };
      return {
        webhookSnapshots,
        statements: [
          buildPiiAccountWebhookOutboxInsert({
            id: eventId,
            tenantId,
            userId,
            eventType: 'account.updated',
            registrationState: account.registration_state,
            changedField: 'custom_profile',
            occurredAt: commitNow,
            attemptSnapshot: {
              accountId: rowAccountId,
              webhookSnapshotJson: serializeAccountWebhookSnapshots(webhookSnapshots) ?? '',
            },
          }),
        ],
      };
    },
  });
}
