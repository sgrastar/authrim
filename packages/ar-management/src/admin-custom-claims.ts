/**
 * Custom Claim Schemas Admin API Endpoints
 *
 * Management endpoints for custom claim schema definitions:
 * - List, create, update, delete custom claim schemas
 * - Rename field_key (2-phase with read consistency)
 * - Retry failed operations
 * - Reserved OIDC claim names
 * - Statistics with KV caching
 *
 * All endpoints require admin authentication via adminAuthMiddleware()
 */

import { accountLifecycleAuditFromContext } from './account-lifecycle-audit';
import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { Context } from 'hono';
import type { Env, AdminAuthContext, DatabaseSource } from '@authrim/ar-lib-core';
import {
  createAuthContextFromHono,
  getTenantIdFromContext,
  type DatabaseAdapter,
  ensureDatabaseAdapter,
  createErrorResponse,
  AR_ERROR_CODES,
  generateId,
  getLogger,
  SchemaLoader,
  CustomClaimSchemaHistoryManager,
  listCustomClaimSchemas,
  getCustomClaimSchemaById,
  findActiveCustomClaimSchemaByFieldKey,
  insertCustomClaimSchema,
  updateCustomClaimSchemaFields,
  deleteCustomClaimSchemaById,
  getRequiredCustomClaimViolationStatuses,
  countUsersWithNonPiiCustomClaimData,
  countUsersWithPiiCustomClaimData,
  listNonPiiFieldUsage,
  countUsersWithNonPiiFieldData,
  countUsersWithPiiFieldData,
  findHeldNonPiiValuesOutside,
  normalizeEnumRules,
  enumValuesOf,
  deleteStoredCustomClaimData,
  renameStoredCustomClaimData,
  resolveCustomClaimRuntimeSourcesFromEnv,
  resolveTenantAssignedDatabaseSourcesFromRegistry,
  CanonicalRuntimeUserStore,
  BUILTIN_PROFILE_CLAIM_KEYS,
  chunkForBoundParameters,
  sqlPlaceholders,
  layerTenantSettingsDocument,
  fieldDecidesPolicyRuleGroup,
} from '@authrim/ar-lib-core';
import { CUSTOM_CLAIM_PRESETS, type CustomClaimPresetField } from './custom-claim-presets';
import { ASSURANCE_IMPORT_COLUMNS } from './admin-shared';
import { recordAdminOperationAudit } from './admin-operation-audit';

/**
 * Hono context type with admin auth variable
 */
type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;

/**
 * Base context type for utility functions
 */
type BaseContext = Context<{ Bindings: Env }>;

/**
 * Cast AdminContext to BaseContext
 */
function asBaseContext(c: AdminContext): BaseContext {
  return c as unknown as BaseContext;
}

/**
 * Create database adapter from context.
 * The route still receives raw Worker bindings, but the custom-claims layer
 * now normalizes them through DatabaseAdapter instead of depending on D1 APIs.
 */
function createAdapterFromContext(c: AdminContext): DatabaseAdapter {
  const tenantId = getTenantIdFromContext(asBaseContext(c));
  return createAuthContextFromHono(asBaseContext(c), tenantId).coreAdapter;
}

function createHistoryManagerFromContext(c: AdminContext): CustomClaimSchemaHistoryManager {
  return new CustomClaimSchemaHistoryManager(createAdapterFromContext(c));
}

async function resolveCustomClaimStorageSources(c: AdminContext, tenantId: string) {
  const [schema, coreStores, piiStores] = await Promise.all([
    resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId),
    resolveTenantAssignedDatabaseSourcesFromRegistry(c.env, {
      tenantId,
      role: 'tenant_core',
      dataRole: 'tenant_core/users',
      maxStores: 32,
      concurrency: 4,
    }),
    resolveTenantAssignedDatabaseSourcesFromRegistry(c.env, {
      tenantId,
      role: 'tenant_pii',
      dataRole: 'tenant_pii',
      maxStores: 32,
      concurrency: 4,
    }),
  ]);
  return {
    schemaDb: schema.schemaDb,
    nonPiiDbs: coreStores.map((store) => store.source),
    piiDbs: piiStores.map((store) => store.source),
  };
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  fn: (value: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  await samlDrAll(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (cursor < values.length) {
        const index = cursor++;
        results[index] = await fn(values[index], index);
      }
    })
  );
  return results;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

type CustomClaimStorageSources = Awaited<ReturnType<typeof resolveCustomClaimStorageSources>>;

async function deleteCustomClaimDataAcrossStores(
  sources: CustomClaimStorageSources,
  input: { tenantId: string; fieldKey: string; isPii: boolean; piiBatchSize?: number }
) {
  const stores = input.isPii ? sources.piiDbs : sources.nonPiiDbs;
  const results = await mapWithConcurrency(stores, 4, (db) =>
    deleteStoredCustomClaimData({
      db: input.isPii ? sources.schemaDb : db,
      dbPii: input.isPii ? db : undefined,
      ...input,
    })
  );
  return {
    affectedUsers: sum(results.map((result) => result.affectedUsers)),
    processedUsers: sum(results.map((result) => result.processedUsers)),
    failedUsers: sum(results.map((result) => result.failedUsers)),
  };
}

async function renameCustomClaimDataAcrossStores(
  sources: CustomClaimStorageSources,
  input: {
    tenantId: string;
    oldKey: string;
    newKey: string;
    isPii: boolean;
    updatedAt?: number;
    piiBatchSize?: number;
  }
) {
  const stores = input.isPii ? sources.piiDbs : sources.nonPiiDbs;
  const results = await mapWithConcurrency(stores, 4, (db) =>
    renameStoredCustomClaimData({
      db: input.isPii ? sources.schemaDb : db,
      dbPii: input.isPii ? db : undefined,
      ...input,
    })
  );
  return {
    affectedUsers: sum(results.map((result) => result.affectedUsers)),
    processedUsers: sum(results.map((result) => result.processedUsers)),
    failedUsers: sum(results.map((result) => result.failedUsers)),
  };
}

async function countNonPiiFieldAcrossStores(
  sources: CustomClaimStorageSources,
  tenantId: string,
  fieldKey: string
): Promise<number> {
  return sum(
    await mapWithConcurrency(sources.nonPiiDbs, 4, (db) =>
      countUsersWithNonPiiFieldData(db, tenantId, fieldKey)
    )
  );
}

async function countPiiFieldAcrossStores(
  sources: CustomClaimStorageSources,
  tenantId: string,
  fieldKey: string
): Promise<number> {
  return sum(
    await mapWithConcurrency(sources.piiDbs, 4, (db) =>
      countUsersWithPiiFieldData(db, tenantId, fieldKey)
    )
  );
}

// =============================================================================
// Constants
// =============================================================================

/** Reserved OIDC claim names that cannot be used as field_key */
const RESERVED_CLAIM_NAMES = new Set([
  ...BUILTIN_PROFILE_CLAIM_KEYS,
  // The account's ID, which the runtime supplies to the persistent_identifier step itself: a
  // custom field of this name must never stand in for it.
  'account_id',
  'sub',
  'iss',
  'aud',
  'exp',
  'iat',
  'jti',
  'nbf',
  'auth_time',
  'nonce',
  'at_hash',
  'c_hash',
  'acr',
  'amr',
  'azp',
  // Standard OIDC claims
  'name',
  'given_name',
  'family_name',
  'middle_name',
  'nickname',
  'preferred_username',
  'profile',
  'picture',
  'website',
  'email',
  'email_verified',
  'gender',
  'birthdate',
  'zoneinfo',
  'locale',
  'phone_number',
  'phone_number_verified',
  'address',
  'updated_at',
  // Address sub-field system claims (stored as individual columns, not JSON)
  'address_formatted',
  'address_street_address',
  'address_locality',
  'address_region',
  'address_postal_code',
  'address_country',
  // CSV import columns that carry identity assurance (evidence, not attributes)
  ...ASSURANCE_IMPORT_COLUMNS,
  // Claims computed from a person's evidence when a token or response is made
  'eduperson_assurance',
  'verified_claims',
]);

/** Valid field types */
const VALID_FIELD_TYPES = ['string', 'number', 'boolean', 'date', 'enum'] as const;
type FieldType = (typeof VALID_FIELD_TYPES)[number];
const VALID_CARDINALITIES = ['single', 'multi'] as const;
type Cardinality = (typeof VALID_CARDINALITIES)[number];

/** field_key pattern: snake_case, starts with letter, max 64 chars */
const FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** Stats KV cache key prefix */
const STATS_CACHE_PREFIX = 'custom_claim_stats:';

/** Stats cache TTL in seconds */
const STATS_CACHE_TTL = 300; // 5 minutes

/** Valid operation statuses for filtering */
const VALID_OPERATION_STATUSES = new Set([
  'active',
  'deleting',
  'renaming',
  'reconfiguring',
  'error',
]);

/** Batch size for PII user data operations */
const PII_BATCH_SIZE = 500;

/** field group key pattern: lower-case symbolic key, max 64 chars */
const UI_GROUP_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

const EXAMPLES_JSON_MAX_BYTES = 8 * 1024;
const EXAMPLES_JSON_MAX_DEPTH = 8;
const EXAMPLES_JSON_MAX_NODES = 500;
const EXAMPLES_JSON_MAX_ARRAY_ITEMS = 100;
const EXAMPLES_JSON_MAX_OBJECT_KEYS = 100;
const EXAMPLES_JSON_MAX_STRING_CHARS = 512;

type FieldUsageProtection = 'none' | 'warn' | 'delete_blocked';

interface FieldUsageBindingView {
  id: string;
  field_key: string;
  binding_type: string;
  binding_id: string;
  protection: FieldUsageProtection;
  reason: string | null;
  source: string;
  metadata: Record<string, unknown> | null;
  is_active: number;
  created_at: number;
  updated_at: number;
}

interface AuthenticationMethodsSettingsView {
  passkeyLoginEnabled: boolean;
  passkeySignupEnabled: boolean;
  emailOtpLoginEnabled: boolean;
  emailOtpSignupEnabled: boolean;
}

// =============================================================================
// Validation Helpers
// =============================================================================

/**
 * Check if a regex pattern is safe from ReDoS.
 * Rejects nested quantifiers and other potentially catastrophic patterns.
 */
function isSafeRegex(pattern: string): boolean {
  if (pattern.length > 128) return false;
  // Detect nested quantifiers in capturing groups: (a+)+, (a*)*
  if (/\([^)]*[+*][^)]*\)[+*?{]/.test(pattern)) return false;
  // Detect nested quantifiers in non-capturing groups: (?:a+)+
  if (/\(\?:[^)]*[+*][^)]*\)[+*?{]/.test(pattern)) return false;
  // Detect overlapping alternation with quantifiers: (a|a)+
  if (/\([^)]*\|[^)]*\)[+*{]/.test(pattern)) return false;
  // Detect adjacent quantifiers: a**,  a++, a+*
  // Note: ] is excluded because it ends a character class (e.g. [a-z]+)
  if (/[+*?}]\s*[+*{]/.test(pattern)) return false;
  // Try to compile the regex
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stored validation_rules: an object, or null when there are none or they cannot be read. D1
 * keeps them as JSON text; PostgreSQL (jsonb) answers the object itself.
 */
function parseStoredRules(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/** The bytes of the JSON as stored (UTF-8), which is what the size limit is about. */
const jsonBytes = (json: string) => new TextEncoder().encode(json).length;

/**
 * The 409 refusing enum rules that leave out values users hold, or null when every held value is
 * still allowed. A non-PII attribute is read by value; an encrypted (PII) one only as a whole, so
 * any holder of it refuses narrower rules.
 */
async function enumValuesInUse(
  c: AdminContext,
  tenantId: string,
  fieldKey: string,
  allowed: string[],
  cardinality: 'single' | 'multi',
  isPii: boolean
): Promise<Response | null> {
  const sources = await resolveCustomClaimStorageSources(c, tenantId);
  if (isPii) {
    const holders = Number(await countPiiFieldAcrossStores(sources, tenantId, fieldKey)) || 0;
    if (holders === 0) return null;
    return c.json(
      {
        error: 'enum_value_in_use',
        error_description:
          'The attribute is encrypted, so its users cannot be counted by value; narrow its choices only while no user holds the attribute.',
        reason: 'encrypted',
        values: [],
        holders,
      },
      409
    );
  }
  // The values to report (some from each store), then how many hold each of them in every store:
  // a store that listed other values first must still count these.
  const found = await mapWithConcurrency(sources.nonPiiDbs, 4, (db) =>
    findHeldNonPiiValuesOutside(db, tenantId, fieldKey, allowed, cardinality, { limit: 20 })
  );
  // A store too large to read in full cannot show that no held value is left out: refused.
  const unverifiable = () =>
    c.json(
      {
        error: 'enum_value_in_use',
        error_description:
          'The attribute has too many users to check its values; the choices were not narrowed.',
        reason: 'unverifiable',
        values: [],
      },
      409
    );
  if (found.some((result) => !result.complete)) return unverifiable();
  const reported = [...new Set(found.flatMap((result) => [...result.counts.keys()]))].slice(0, 20);
  if (reported.length === 0) return null;
  const totals = new Map<string, number>(reported.map((value) => [value, 0]));
  const counts =
    sources.nonPiiDbs.length > 1
      ? await mapWithConcurrency(sources.nonPiiDbs, 4, (db) =>
          findHeldNonPiiValuesOutside(db, tenantId, fieldKey, allowed, cardinality, {
            only: reported,
          })
        )
      : found;
  if (counts.some((result) => !result.complete)) return unverifiable();
  for (const result of counts) {
    for (const [value, count] of result.counts) {
      if (totals.has(value)) totals.set(value, (totals.get(value) ?? 0) + count);
    }
  }
  const held = [...totals].filter(([, users]) => users > 0);
  if (held.length === 0) return null;
  return c.json(
    {
      error: 'enum_value_in_use',
      error_description: 'Users hold values that the new choices do not allow.',
      reason: 'held',
      values: held.map(([value, users]) => ({ value, users })),
    },
    409
  );
}

/**
 * The largest validation_rules JSON: enum rules carry each choice's labels in every Login UI
 * language (100 choices), the others a few numbers or a pattern.
 */
function rulesSizeLimit(fieldType: string): number {
  return fieldType === 'enum' ? 64 * 1024 : 4096;
}

/**
 * Validate validation_rules based on field_type. `rules` is what is stored when valid: the input,
 * or for an enum its normalized form (enum_values derived from enum_options, labels trimmed).
 */
function validateValidationRules(
  fieldType: FieldType,
  rules: unknown
): { valid: boolean; error?: string; rules?: unknown } {
  if (rules === null || rules === undefined) return { valid: true };
  if (typeof rules !== 'object' || Array.isArray(rules)) {
    return { valid: false, error: 'validation_rules must be an object' };
  }
  const r = rules as Record<string, unknown>;

  switch (fieldType) {
    case 'string': {
      const allowed = new Set(['min_length', 'max_length', 'pattern']);
      for (const key of Object.keys(r)) {
        if (!allowed.has(key))
          return { valid: false, error: `Unknown string validation key: ${key}` };
      }
      if (r.min_length !== undefined && (typeof r.min_length !== 'number' || r.min_length < 0))
        return { valid: false, error: 'min_length must be a non-negative number' };
      if (r.max_length !== undefined && (typeof r.max_length !== 'number' || r.max_length < 1))
        return { valid: false, error: 'max_length must be a positive number' };
      if (r.min_length !== undefined && r.max_length !== undefined && r.min_length > r.max_length)
        return { valid: false, error: 'min_length cannot exceed max_length' };
      if (r.pattern !== undefined) {
        if (typeof r.pattern !== 'string')
          return { valid: false, error: 'pattern must be a string' };
        if (!isSafeRegex(r.pattern))
          return {
            valid: false,
            error:
              'pattern is invalid or potentially unsafe (max 128 chars, no nested quantifiers)',
          };
      }
      return { valid: true };
    }
    case 'number': {
      const allowed = new Set(['min', 'max']);
      for (const key of Object.keys(r)) {
        if (!allowed.has(key))
          return { valid: false, error: `Unknown number validation key: ${key}` };
      }
      if (r.min !== undefined && typeof r.min !== 'number')
        return { valid: false, error: 'min must be a number' };
      if (r.max !== undefined && typeof r.max !== 'number')
        return { valid: false, error: 'max must be a number' };
      if (r.min !== undefined && r.max !== undefined && r.min > r.max)
        return { valid: false, error: 'min cannot exceed max' };
      return { valid: true };
    }
    case 'enum': {
      const normalized = normalizeEnumRules(r);
      return normalized.ok
        ? { valid: true, rules: normalized.rules }
        : { valid: false, error: normalized.error };
    }
    case 'date': {
      const allowed = new Set(['min_date', 'max_date']);
      for (const key of Object.keys(r)) {
        if (!allowed.has(key))
          return { valid: false, error: `Unknown date validation key: ${key}` };
      }
      if (r.min_date !== undefined && typeof r.min_date !== 'string')
        return { valid: false, error: 'min_date must be a string (ISO 8601)' };
      if (r.max_date !== undefined && typeof r.max_date !== 'string')
        return { valid: false, error: 'max_date must be a string (ISO 8601)' };
      return { valid: true };
    }
    case 'boolean':
      if (Object.keys(r).length > 0)
        return { valid: false, error: 'boolean type does not support validation rules' };
      return { valid: true };
    default:
      return { valid: false, error: `Unknown field type: ${fieldType}` };
  }
}

function normalizeSettingBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return fallback;
}

async function resolveAuthenticationMethodsSettings(
  env: Env,
  tenantId: string
): Promise<AuthenticationMethodsSettingsView> {
  const defaults: AuthenticationMethodsSettingsView = {
    passkeyLoginEnabled: true,
    passkeySignupEnabled: true,
    emailOtpLoginEnabled: false,
    emailOtpSignupEnabled: false,
  };

  try {
    const raw = await env.SETTINGS?.get(`settings:tenant:${tenantId}:authentication-methods`);
    const stored: unknown = raw ? JSON.parse(raw) : {};
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return defaults;
    // The platform's Default methods under the tenant's (default-profile-layer.ts).
    const settings = await layerTenantSettingsDocument(
      env,
      'authentication-methods',
      stored as Record<string, unknown>
    );
    const legacyPasskeyEnabled = settings['authentication-methods.passkey.enabled'];
    const legacyEmailOtpEnabled = settings['authentication-methods.email_otp.enabled'];
    return {
      passkeyLoginEnabled: normalizeSettingBoolean(
        settings['authentication-methods.passkey.login_enabled'],
        normalizeSettingBoolean(legacyPasskeyEnabled, defaults.passkeyLoginEnabled)
      ),
      passkeySignupEnabled: normalizeSettingBoolean(
        settings['authentication-methods.passkey.signup_enabled'],
        normalizeSettingBoolean(legacyPasskeyEnabled, defaults.passkeySignupEnabled)
      ),
      emailOtpLoginEnabled: normalizeSettingBoolean(
        settings['authentication-methods.email_otp.login_enabled'],
        normalizeSettingBoolean(legacyEmailOtpEnabled, defaults.emailOtpLoginEnabled)
      ),
      emailOtpSignupEnabled: normalizeSettingBoolean(
        settings['authentication-methods.email_otp.signup_enabled'],
        normalizeSettingBoolean(legacyEmailOtpEnabled, defaults.emailOtpSignupEnabled)
      ),
    };
  } catch {
    return defaults;
  }
}

function createDerivedFieldUsageBinding(
  fieldKey: string,
  bindingId: string,
  reason: string,
  metadata: Record<string, unknown> = {}
): FieldUsageBindingView {
  return {
    id: `derived:${bindingId}:${fieldKey}`,
    field_key: fieldKey,
    binding_type: 'authentication_method',
    binding_id: bindingId,
    protection: 'delete_blocked',
    reason,
    source: 'derived',
    metadata,
    is_active: 1,
    created_at: 0,
    updated_at: 0,
  };
}

async function resolveDerivedFieldUsageBindings(
  env: Env,
  tenantId: string
): Promise<FieldUsageBindingView[]> {
  const settings = await resolveAuthenticationMethodsSettings(env, tenantId);
  const bindings: FieldUsageBindingView[] = [];

  if (settings.passkeySignupEnabled) {
    bindings.push(
      createDerivedFieldUsageBinding(
        'name',
        'passkey.signup',
        'Passkey signup collects the user display name.',
        { method: 'passkey', flow: 'signup' }
      ),
      createDerivedFieldUsageBinding(
        'email',
        'passkey.signup',
        'Passkey signup collects the user email address.',
        { method: 'passkey', flow: 'signup' }
      )
    );
  }

  if (settings.emailOtpLoginEnabled) {
    bindings.push(
      createDerivedFieldUsageBinding(
        'email',
        'email_otp.login',
        'Email OTP login resolves users by email address.',
        { method: 'email_otp', flow: 'login' }
      ),
      createDerivedFieldUsageBinding(
        'email_verified',
        'email_otp.login',
        'Email OTP login depends on verified email state.',
        { method: 'email_otp', flow: 'login' }
      )
    );
  }

  if (settings.emailOtpSignupEnabled) {
    bindings.push(
      createDerivedFieldUsageBinding(
        'name',
        'email_otp.signup',
        'Email OTP signup collects the user display name.',
        { method: 'email_otp', flow: 'signup' }
      ),
      createDerivedFieldUsageBinding(
        'email',
        'email_otp.signup',
        'Email OTP signup collects and verifies the user email address.',
        { method: 'email_otp', flow: 'signup' }
      ),
      createDerivedFieldUsageBinding(
        'email_verified',
        'email_otp.signup',
        'Email OTP signup writes verified email state.',
        { method: 'email_otp', flow: 'signup' }
      )
    );
  }

  return bindings;
}

function parseUsageMetadata(value: string | null | undefined): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed metadata accepted before stricter validation existed.
  }
  return null;
}

/** SQLite's default (BINARY) text order. */
function compareSqlText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function listStoredFieldUsageBindings(
  adapter: DatabaseAdapter,
  tenantId: string,
  fieldKeys?: string[]
): Promise<FieldUsageBindingView[]> {
  try {
    type StoredBindingEntry = {
      id?: string;
      field_key?: string;
      binding_type?: string;
      binding_id?: string;
      protection?: FieldUsageProtection;
      reason?: string | null;
      source?: string;
      metadata_json?: string | null;
      metadata?: Record<string, unknown> | null;
      is_active?: number | boolean;
      created_at?: number;
      updated_at?: number;
    };
    type SchemaUsageRow = {
      field_key: string;
      usage_bindings_json: string | null;
    };
    // The keys go in chunks (D1 binds at most 100 parameters), merged in one order.
    const keyChunks: (string[] | null)[] =
      fieldKeys && fieldKeys.length > 0 ? chunkForBoundParameters(fieldKeys, 1) : [null];
    const results: FieldUsageBindingView[] = [];
    for (const keys of keyChunks) {
      const fieldFilter = keys ? ` AND field_key IN (${sqlPlaceholders(keys.length)})` : '';
      const schemaRows = await adapter.query<SchemaUsageRow>(
        `SELECT field_key, usage_bindings_json
           FROM custom_claim_schemas
          WHERE tenant_id = ?${fieldFilter}`,
        [tenantId, ...(keys ?? [])]
      );
      for (const row of schemaRows) {
        if (!row.usage_bindings_json) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.usage_bindings_json);
        } catch {
          continue;
        }
        if (!Array.isArray(parsed)) continue;
        for (const item of parsed as StoredBindingEntry[]) {
          if (!item || typeof item !== 'object') continue;
          if (item.is_active === 0 || item.is_active === false) continue;
          if (!item.binding_type || !item.binding_id) continue;
          const metadata =
            item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)
              ? item.metadata
              : parseUsageMetadata(item.metadata_json ?? null);
          results.push({
            id: item.id ?? `${item.binding_type}:${item.binding_id}:${row.field_key}`,
            field_key: item.field_key ?? row.field_key,
            binding_type: item.binding_type,
            binding_id: item.binding_id,
            protection: item.protection ?? 'none',
            reason: item.reason ?? null,
            source: item.source ?? 'stored',
            metadata,
            is_active: 1,
            created_at: typeof item.created_at === 'number' ? item.created_at : 0,
            updated_at: typeof item.updated_at === 'number' ? item.updated_at : 0,
          });
        }
      }
    }
    results.sort(
      (left, right) =>
        compareSqlText(left.binding_type, right.binding_type) ||
        compareSqlText(left.binding_id, right.binding_id)
    );
    return results;
  } catch {
    return [];
  }
}

async function resolveFieldUsageBindings(
  env: Env,
  adapter: DatabaseAdapter,
  tenantId: string,
  fieldKeys?: string[]
): Promise<FieldUsageBindingView[]> {
  const fieldKeySet = fieldKeys && fieldKeys.length > 0 ? new Set(fieldKeys) : null;
  const [stored, derived] = await Promise.all([
    listStoredFieldUsageBindings(adapter, tenantId, fieldKeys),
    resolveDerivedFieldUsageBindings(env, tenantId),
  ]);

  return [...stored, ...derived].filter(
    (binding) => !fieldKeySet || fieldKeySet.has(binding.field_key)
  );
}

function attachFieldUsageBindings<T extends Record<string, unknown>>(
  schemas: T[],
  bindings: FieldUsageBindingView[]
): Array<T & { usage_bindings: FieldUsageBindingView[]; is_system_used: boolean }> {
  const bindingsByField = new Map<string, FieldUsageBindingView[]>();
  for (const binding of bindings) {
    const list = bindingsByField.get(binding.field_key) ?? [];
    list.push(binding);
    bindingsByField.set(binding.field_key, list);
  }

  return schemas.map((schema) => {
    const fieldBindings = bindingsByField.get(String(schema.field_key)) ?? [];
    return {
      ...schema,
      usage_bindings: fieldBindings,
      is_system_used: fieldBindings.some((binding) => binding.protection === 'delete_blocked'),
    };
  });
}

/**
 * Normalize claim_namespace: validate URL scheme, ensure trailing '/', remove double slashes
 */
function normalizeNamespace(
  ns: string | null | undefined
): { valid: true; value: string | null } | { valid: false; error: string } {
  if (!ns) return { valid: true, value: null };
  let result = ns.trim();
  if (!result) return { valid: true, value: null };
  if (result.length > 255) {
    return { valid: false, error: 'claim_namespace must be at most 255 characters' };
  }
  // Must start with http:// or https://
  if (!/^https?:\/\//.test(result)) {
    return { valid: false, error: 'claim_namespace must start with http:// or https://' };
  }
  // Remove trailing double slashes, then ensure single trailing slash
  result = result.replace(/\/+$/, '') + '/';
  return { valid: true, value: result };
}

function normalizeExamplesJson(
  rawExamples: unknown
): { valid: true; value: string } | { valid: false; reason: string } {
  let value: unknown;
  if (typeof rawExamples === 'string') {
    try {
      value = JSON.parse(rawExamples);
    } catch {
      return { valid: false, reason: 'examples_json must be valid JSON' };
    }
  } else {
    value = rawExamples;
  }

  const budget = validateExamplesJsonBudget(value);
  if (!budget.valid) {
    return { valid: false, reason: budget.reason };
  }

  try {
    const normalized = JSON.stringify(value);
    const bytes = new TextEncoder().encode(normalized).length;
    if (bytes > EXAMPLES_JSON_MAX_BYTES) {
      return {
        valid: false,
        reason: `examples_json must be at most ${EXAMPLES_JSON_MAX_BYTES} bytes`,
      };
    }
    return { valid: true, value: normalized };
  } catch {
    return { valid: false, reason: 'examples_json must be serializable JSON' };
  }
}

function validateExamplesJsonBudget(
  value: unknown
): { valid: true } | { valid: false; reason: string } {
  const seen = new WeakSet<object>();
  let nodeCount = 0;

  const visit = (item: unknown, depth: number): string | null => {
    nodeCount += 1;
    if (nodeCount > EXAMPLES_JSON_MAX_NODES) {
      return `examples_json must contain at most ${EXAMPLES_JSON_MAX_NODES} JSON nodes`;
    }
    if (depth > EXAMPLES_JSON_MAX_DEPTH) {
      return `examples_json must be at most ${EXAMPLES_JSON_MAX_DEPTH} levels deep`;
    }
    if (typeof item === 'string' && item.length > EXAMPLES_JSON_MAX_STRING_CHARS) {
      return `examples_json string values must be at most ${EXAMPLES_JSON_MAX_STRING_CHARS} characters`;
    }
    if (item === undefined || item === null || typeof item !== 'object') {
      return null;
    }
    if (seen.has(item)) {
      return 'examples_json must not contain circular references';
    }
    seen.add(item);

    if (Array.isArray(item)) {
      if (item.length > EXAMPLES_JSON_MAX_ARRAY_ITEMS) {
        return `examples_json arrays must contain at most ${EXAMPLES_JSON_MAX_ARRAY_ITEMS} items`;
      }
      for (const child of item) {
        const error = visit(child, depth + 1);
        if (error) return error;
      }
      return null;
    }

    const entries = Object.entries(item);
    if (entries.length > EXAMPLES_JSON_MAX_OBJECT_KEYS) {
      return `examples_json objects must contain at most ${EXAMPLES_JSON_MAX_OBJECT_KEYS} keys`;
    }
    for (const [, child] of entries) {
      const error = visit(child, depth + 1);
      if (error) return error;
    }
    return null;
  };

  const error = visit(value, 0);
  return error ? { valid: false, reason: error } : { valid: true };
}

function normalizeUiGroupMetadata(body: Record<string, unknown>):
  | {
      valid: true;
      value: {
        ui_group_key: string | null;
        ui_group_label: string | null;
        ui_group_order: number;
        ui_field_order: number;
        examples_json: string | null;
      };
    }
  | { valid: false; field: string; reason: string } {
  const rawGroupKey = body.ui_group_key;
  const rawGroupLabel = body.ui_group_label;
  const rawGroupOrder = body.ui_group_order;
  const rawFieldOrder = body.ui_field_order;
  const rawExamples = body.examples_json;

  let uiGroupKey: string | null = null;
  if (rawGroupKey !== undefined && rawGroupKey !== null) {
    if (typeof rawGroupKey !== 'string' || !UI_GROUP_KEY_PATTERN.test(rawGroupKey)) {
      return {
        valid: false,
        field: 'ui_group_key',
        reason: 'ui_group_key must be lower-case and at most 64 characters',
      };
    }
    uiGroupKey = rawGroupKey;
  }

  let uiGroupLabel: string | null = null;
  if (rawGroupLabel !== undefined && rawGroupLabel !== null) {
    if (typeof rawGroupLabel !== 'string' || rawGroupLabel.length > 100) {
      return {
        valid: false,
        field: 'ui_group_label',
        reason: 'ui_group_label must be a string of at most 100 characters',
      };
    }
    uiGroupLabel = rawGroupLabel;
  }

  const uiGroupOrder =
    typeof rawGroupOrder === 'number' && Number.isFinite(rawGroupOrder)
      ? Math.trunc(rawGroupOrder)
      : 90;
  const uiFieldOrder =
    typeof rawFieldOrder === 'number' && Number.isFinite(rawFieldOrder)
      ? Math.trunc(rawFieldOrder)
      : typeof body.display_order === 'number' && Number.isFinite(body.display_order)
        ? Math.trunc(body.display_order)
        : 100;

  let examplesJson: string | null = null;
  if (rawExamples !== undefined && rawExamples !== null) {
    const normalized = normalizeExamplesJson(rawExamples);
    if (!normalized.valid) {
      return {
        valid: false,
        field: 'examples_json',
        reason: normalized.reason,
      };
    }
    examplesJson = normalized.value;
  }

  return {
    valid: true,
    value: {
      ui_group_key: uiGroupKey,
      ui_group_label: uiGroupLabel,
      ui_group_order: uiGroupOrder,
      ui_field_order: uiFieldOrder,
      examples_json: examplesJson,
    },
  };
}

/**
 * Invalidate stats cache for a tenant
 */
async function invalidateStatsCache(c: AdminContext, tenantId: string): Promise<void> {
  try {
    const kv = c.env.SETTINGS || c.env.AUTHRIM_CONFIG;
    if (kv) {
      await kv.delete(`${STATS_CACHE_PREFIX}${tenantId}`);
    }
  } catch {
    // Cache invalidation failure is non-critical
  }
}

/**
 * Invalidate the schema resolver KV cache after CUD operations
 */
async function invalidateSchemaCache(c: AdminContext, tenantId: string): Promise<void> {
  try {
    const kv = c.env.AUTHRIM_CONFIG || null;
    if (kv) {
      const loader = new SchemaLoader(createAdapterFromContext(c), kv);
      await loader.invalidateCache(tenantId);
    }
  } catch {
    // Cache invalidation failure is non-critical
  }
}

async function seedPresetCustomClaimSchemas(
  adapter: DatabaseAdapter,
  tenantId: string,
  schemas: CustomClaimPresetField[]
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  let createdCount = 0;

  for (const schema of schemas) {
    const existing = await adapter.queryOne<{ id: string }>(
      'SELECT id FROM custom_claim_schemas WHERE tenant_id = ? AND field_key = ?',
      [tenantId, schema.field_key]
    );
    if (existing) {
      continue;
    }

    await adapter.execute(
      `INSERT INTO custom_claim_schemas (
        id, tenant_id, field_key, active_field_key, display_label, field_type, cardinality,
        is_pii, is_required, is_active, is_system,
        is_searchable, is_exportable, is_vc_claim,
        include_in_id_token, include_in_userinfo, include_in_introspection,
        scope_mode, display_order, ui_group_key, ui_group_label, ui_group_order, ui_field_order,
        examples_json, schema_version, operation_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?, ?, 0, 0, 0, 0, 'any', ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
      [
        generateId(),
        tenantId,
        schema.field_key,
        schema.field_key,
        schema.display_label,
        schema.field_type,
        schema.cardinality ?? 'single',
        schema.is_pii,
        schema.is_searchable,
        schema.is_exportable,
        schema.display_order,
        schema.ui_group_key,
        schema.ui_group_label,
        schema.ui_group_order,
        schema.ui_field_order,
        schema.examples_json,
        now,
        now,
      ]
    );
    createdCount += 1;
  }

  if (createdCount > 0) {
    await adapter.execute(
      `INSERT INTO core_coordination_state (
        scope_id, namespace, state_key, epoch_or_version, created_at, updated_at
      ) VALUES (?, 'dynamic_group_epoch', 'singleton', 1, ?, ?)
      ON CONFLICT (scope_id, namespace, state_key)
      DO UPDATE SET epoch_or_version = COALESCE(core_coordination_state.epoch_or_version, 0) + 1,
                    updated_at = excluded.updated_at`,
      [tenantId, now, now]
    );
  }

  return createdCount;
}

// =============================================================================
// Handlers
// =============================================================================

/**
 * GET /api/admin/custom-claims
 * List custom claim schemas with filtering and pagination
 */
export async function adminCustomClaimsListHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const page = parseInt(c.req.query('page') || '1');
    const limit = Math.min(parseInt(c.req.query('limit') || '50'), 100);
    const offset = (page - 1) * limit;

    // Filter parameters
    const search = c.req.query('search');
    const fieldType = c.req.query('field_type');
    const isPii = c.req.query('is_pii');
    const isActive = c.req.query('is_active');
    const isSystem = c.req.query('is_system');
    const operationStatus = c.req.query('operation_status');
    const { schemas, total } = await listCustomClaimSchemas(adapter, {
      tenantId,
      search,
      fieldType: fieldType && VALID_FIELD_TYPES.includes(fieldType as FieldType) ? fieldType : null,
      isPii: isPii === '0' || isPii === '1' ? parseInt(isPii, 10) : null,
      isActive: isActive === '0' || isActive === '1' ? parseInt(isActive, 10) : null,
      isSystem: isSystem === '0' || isSystem === '1' ? parseInt(isSystem, 10) : null,
      operationStatus:
        operationStatus && VALID_OPERATION_STATUSES.has(operationStatus) ? operationStatus : null,
      limit,
      offset,
    });

    const bindings = await resolveFieldUsageBindings(
      c.env,
      adapter,
      tenantId,
      schemas.map((schema) => String(schema.field_key))
    );

    return c.json({
      schemas: attachFieldUsageBindings(schemas, bindings),
      pagination: {
        page,
        limit,
        total,
        total_pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Failed to list custom claim schemas:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * GET /api/admin/custom-claims/presets
 * List available schema presets and tenant-local existing field keys.
 */
export async function adminCustomClaimPresetsListHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const rows = await adapter.query<{ field_key: string }>(
      'SELECT field_key FROM custom_claim_schemas WHERE tenant_id = ? AND is_active = 1',
      [tenantId]
    );

    return c.json({
      presets: CUSTOM_CLAIM_PRESETS,
      existing_field_keys: rows.map((row) => row.field_key),
    });
  } catch (error) {
    console.error('Failed to list custom claim presets:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/custom-claims/presets/apply
 * Apply selected preset fields as system schemas for the current tenant.
 */
export async function adminCustomClaimPresetApplyHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const body = await c.req.json().catch(() => ({}));
    const presetId = typeof body.preset_id === 'string' ? body.preset_id : null;
    const preset = presetId
      ? CUSTOM_CLAIM_PRESETS.find((candidate) => candidate.id === presetId)
      : null;

    if (!preset) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'preset_id', reason: 'Unknown custom claim preset' },
      });
    }

    const requestedFieldKeys =
      Array.isArray(body.field_keys) &&
      body.field_keys.every((value: unknown) => typeof value === 'string')
        ? new Set<string>(body.field_keys)
        : null;
    const selectedFields = requestedFieldKeys
      ? preset.fields.filter((field) => requestedFieldKeys.has(field.field_key))
      : preset.fields;

    if (requestedFieldKeys) {
      const knownKeys = new Set(preset.fields.map((field) => field.field_key));
      const unknownKeys = [...requestedFieldKeys].filter((fieldKey) => !knownKeys.has(fieldKey));
      if (unknownKeys.length > 0) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: {
            field: 'field_keys',
            reason: `Unknown preset field keys: ${unknownKeys.join(', ')}`,
          },
        });
      }
    }

    if (selectedFields.length === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'field_keys', reason: 'At least one preset field must be selected' },
      });
    }

    const existingRows = await adapter.query<{ field_key: string }>(
      'SELECT field_key FROM custom_claim_schemas WHERE tenant_id = ?',
      [tenantId]
    );
    const existingFieldKeys = new Set(existingRows.map((row) => row.field_key));
    const createFields = selectedFields.filter((field) => !existingFieldKeys.has(field.field_key));
    const skippedFieldKeys = selectedFields
      .filter((field) => existingFieldKeys.has(field.field_key))
      .map((field) => field.field_key);

    const createdCount = await seedPresetCustomClaimSchemas(adapter, tenantId, createFields);

    await invalidateStatsCache(c, tenantId);
    await invalidateSchemaCache(c, tenantId);

    await recordAdminOperationAudit(asBaseContext(c), {
      action: 'custom_claim.preset_applied',
      resourceType: 'custom_claim_schema',
      resourceId: preset.id,
      metadata: {
        preset_id: preset.id,
        requested_field_keys: selectedFields.map((field) => field.field_key),
        created_field_keys: createFields.map((field) => field.field_key),
        skipped_field_keys: skippedFieldKeys,
      },
    });

    return c.json({
      preset_id: preset.id,
      created_count: createdCount,
      skipped_count: skippedFieldKeys.length,
      created_field_keys: createFields.map((field) => field.field_key),
      skipped_field_keys: skippedFieldKeys,
    });
  } catch (error) {
    console.error('Failed to apply custom claim preset:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/custom-claims
 * Create a new custom claim schema
 */
export async function adminCustomClaimCreateHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const body = await c.req.json();
    const showOnRegistration = !!body.show_on_registration;
    const registrationRequired = !!body.registration_required;

    // Validate required fields
    const { field_key, display_label, field_type = 'string' } = body;

    if (!field_key || typeof field_key !== 'string') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'field_key', reason: 'field_key is required' },
      });
    }

    if (!FIELD_KEY_PATTERN.test(field_key)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'field_key',
          reason: 'Must be snake_case, start with a letter, and be at most 64 characters',
        },
      });
    }

    if (RESERVED_CLAIM_NAMES.has(field_key)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'field_key',
          reason: `'${field_key}' is a reserved or built-in profile field name`,
        },
      });
    }

    // Block creating system claims via admin API
    if (body.is_system) {
      return c.json(
        {
          error: 'forbidden',
          error_description: 'System claims can only be created via migration',
        },
        403
      );
    }

    if (!display_label || typeof display_label !== 'string') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'display_label', reason: 'display_label is required' },
      });
    }

    if (display_label.length > 255) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'display_label',
          reason: 'display_label must be at most 255 characters',
        },
      });
    }

    if (body.description !== undefined && body.description !== null) {
      if (typeof body.description !== 'string' || body.description.length > 2000) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'description',
            reason: 'description must be a string of at most 2000 characters',
          },
        });
      }
    }

    if (!VALID_FIELD_TYPES.includes(field_type as FieldType)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'field_type',
          reason: `Must be one of: ${VALID_FIELD_TYPES.join(', ')}`,
        },
      });
    }

    const cardinality = body.cardinality ?? 'single';
    if (!VALID_CARDINALITIES.includes(cardinality as Cardinality)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'cardinality',
          reason: `Must be one of: ${VALID_CARDINALITIES.join(', ')}`,
        },
      });
    }

    // Validate validation_rules (pre-serialize for size check + reuse)
    let validationRulesJson: string | null = null;
    if (body.validation_rules !== undefined && body.validation_rules !== null) {
      const rulesCheck = validateValidationRules(field_type, body.validation_rules);
      if (!rulesCheck.valid) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'validation_rules', reason: rulesCheck.error! },
        });
      }
      // Measured as stored: normalized, in UTF-8 bytes.
      validationRulesJson = JSON.stringify(rulesCheck.rules ?? body.validation_rules);
      const limit = rulesSizeLimit(String(field_type));
      if (jsonBytes(validationRulesJson) > limit) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'validation_rules',
            reason: `validation_rules JSON must be at most ${limit / 1024}KB`,
          },
        });
      }
    }

    // Validate required_scopes
    let requiredScopesJson: string | null = null;
    if (body.required_scopes !== undefined && body.required_scopes !== null) {
      if (!Array.isArray(body.required_scopes)) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'required_scopes', reason: 'Must be an array of strings' },
        });
      }
      if (body.required_scopes.length > 50) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'required_scopes',
            reason: 'required_scopes must have at most 50 items',
          },
        });
      }
      if (!body.required_scopes.every((s: unknown) => typeof s === 'string' && s.length > 0)) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'required_scopes',
            reason: 'Each scope must be a non-empty string',
          },
        });
      }
      requiredScopesJson = JSON.stringify(body.required_scopes);
    }

    // Validate scope_mode
    const scopeMode = body.scope_mode || 'any';
    if (scopeMode !== 'all' && scopeMode !== 'any') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'scope_mode', reason: "Must be 'all' or 'any'" },
      });
    }

    // Validate claim_namespace
    let claimNamespaceValue: string | null = null;
    if (body.claim_namespace !== undefined && body.claim_namespace !== null) {
      const nsResult = normalizeNamespace(body.claim_namespace);
      if (!nsResult.valid) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'claim_namespace', reason: nsResult.error },
        });
      }
      claimNamespaceValue = nsResult.value;
    }

    const uiMetadata = normalizeUiGroupMetadata(body);
    if (!uiMetadata.valid) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: uiMetadata.field, reason: uiMetadata.reason },
      });
    }

    // Check for duplicate active field_key
    const existing = await findActiveCustomClaimSchemaByFieldKey(adapter, tenantId, field_key);
    if (existing) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'field_key',
          reason: `An active schema with field_key '${field_key}' already exists`,
        },
      });
    }

    const now = Math.floor(Date.now() / 1000);
    const id = generateId();
    const adminAuth = c.get('adminAuth');
    const createdBy = adminAuth?.userId || null;

    await insertCustomClaimSchema(adapter, {
      id,
      tenant_id: tenantId,
      field_key,
      display_label,
      field_type,
      cardinality,
      is_pii: body.is_pii ? 1 : 0,
      is_required: body.is_required ? 1 : 0,
      is_active: 1,
      validation_rules: validationRulesJson,
      // Schema Settings defines storage only. Runtime release is authorized by
      // Schema Mapping and an active Destination Profile.
      include_in_id_token: 0,
      include_in_userinfo: 0,
      include_in_introspection: 0,
      required_scopes: requiredScopesJson,
      scope_mode: scopeMode,
      is_searchable: body.is_searchable !== false ? 1 : 0,
      is_exportable: body.is_exportable !== false ? 1 : 0,
      is_vc_claim: body.is_vc_claim ? 1 : 0,
      claim_namespace: claimNamespaceValue,
      description: body.description || null,
      display_order: body.display_order ?? 100,
      schema_version: 1,
      operation_status: 'active',
      created_by: createdBy,
      created_at: now,
      updated_at: now,
      show_on_registration: showOnRegistration ? 1 : 0,
      registration_required: registrationRequired ? 1 : 0,
      registration_order: body.registration_order || 0,
      registration_placeholder: body.registration_placeholder || null,
      ...uiMetadata.value,
    });

    // Fetch created schema
    const created = await getCustomClaimSchemaById(adapter, tenantId, id);

    await recordAdminOperationAudit(asBaseContext(c), {
      action: 'create',
      resourceType: 'custom_claim_schema',
      resourceId: id,
      metadata: {
        field_key,
        field_type,
        is_pii: body.is_pii ? 1 : 0,
      },
    });

    // Record history
    try {
      const historyManager = createHistoryManagerFromContext(c);
      const adminAuth = c.get('adminAuth');
      await historyManager.recordChange({
        schemaId: id,
        tenantId,
        operation: 'create',
        previousSnapshot: null,
        newSnapshot: created as Record<string, unknown>,
        actorId: adminAuth?.userId,
        actorType: 'admin',
        changeSource: 'admin_api',
      });
    } catch {
      // History recording failure is non-critical
    }

    await invalidateStatsCache(c, tenantId);
    await invalidateSchemaCache(c, tenantId);

    return c.json({ schema: created }, 201);
  } catch (error) {
    console.error('Failed to create custom claim schema:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * GET /api/admin/custom-claims/reserved-names
 * Return list of reserved OIDC claim names
 */
export async function adminCustomClaimsReservedNamesHandler(c: AdminContext) {
  return c.json({
    reserved_names: Array.from(RESERVED_CLAIM_NAMES).sort(),
  });
}

/**
 * GET /api/admin/custom-claims/stats
 * Custom claims statistics with KV caching
 */
export async function adminCustomClaimsStatsHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const storageSources = await resolveCustomClaimStorageSources(c, tenantId);

    // Check KV cache
    const kv = c.env.SETTINGS || c.env.AUTHRIM_CONFIG;
    if (kv) {
      const cached = await kv.get(`${STATS_CACHE_PREFIX}${tenantId}`);
      if (cached) {
        try {
          return c.json(JSON.parse(cached));
        } catch {
          // Corrupted cache - delete and regenerate
          await kv.delete(`${STATS_CACHE_PREFIX}${tenantId}`);
        }
      }
    }

    // Total schemas
    const totalResult = await adapter.query<{ count: number }>(
      'SELECT COUNT(*) as count FROM custom_claim_schemas WHERE tenant_id = ?',
      [tenantId]
    );

    // Non-PII count
    const nonPiiResult = await adapter.query<{ count: number }>(
      'SELECT COUNT(*) as count FROM custom_claim_schemas WHERE tenant_id = ? AND is_pii = 0 AND is_active = 1',
      [tenantId]
    );

    // PII count
    const piiResult = await adapter.query<{ count: number }>(
      'SELECT COUNT(*) as count FROM custom_claim_schemas WHERE tenant_id = ? AND is_pii = 1 AND is_active = 1',
      [tenantId]
    );

    // Non-PII user data count (from user_custom_fields)
    const nonPiiUserCount = sum(
      await mapWithConcurrency(storageSources.nonPiiDbs, 4, (db) =>
        countUsersWithNonPiiCustomClaimData(db, tenantId)
      )
    );

    // PII approximate count (users with any custom PII data)
    let piiUserCount = 0;
    try {
      piiUserCount = sum(
        await mapWithConcurrency(storageSources.piiDbs, 4, (db) =>
          countUsersWithPiiCustomClaimData(db, tenantId)
        )
      );
    } catch {
      // PII DB may not be accessible
      piiUserCount = -1;
    }

    // Per-field usage for non-PII
    const fieldUsageByShard = await mapWithConcurrency(storageSources.nonPiiDbs, 4, (db) =>
      listNonPiiFieldUsage(db, tenantId)
    );
    const fieldUsageMap = new Map<string, number>();
    for (const row of fieldUsageByShard.flat()) {
      fieldUsageMap.set(row.fieldName, (fieldUsageMap.get(row.fieldName) ?? 0) + row.count);
    }
    const fieldUsage = Array.from(fieldUsageMap, ([fieldName, count]) => ({ fieldName, count }));

    // Error state count
    const errorResult = await adapter.query<{ count: number }>(
      "SELECT COUNT(*) as count FROM custom_claim_schemas WHERE tenant_id = ? AND operation_status = 'error'",
      [tenantId]
    );

    const stats = {
      total: totalResult[0]?.count || 0,
      active_non_pii: nonPiiResult[0]?.count || 0,
      active_pii: piiResult[0]?.count || 0,
      non_pii_users_with_data: nonPiiUserCount,
      pii_users_with_data: piiUserCount,
      pii_users_approximate: true,
      field_usage: fieldUsage.map((row) => ({
        field_name: row.fieldName,
        count: row.count,
      })),
      error_count: errorResult[0]?.count || 0,
    };

    // Cache in KV
    if (kv) {
      try {
        await kv.put(`${STATS_CACHE_PREFIX}${tenantId}`, JSON.stringify(stats), {
          expirationTtl: STATS_CACHE_TTL,
        });
      } catch {
        // Cache write failure is non-critical
      }
    }

    return c.json(stats);
  } catch (error) {
    console.error('Failed to get custom claim stats:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/custom-claims/required-violations/detect
 * Re-scan active users for required custom-claim violations and refresh lifecycle_state.
 *
 * This is intentionally server-side because required fields may span Core + PII storage.
 * Admin UI should call this action, then use users list filtering on lifecycle_state=incomplete.
 */
export async function adminCustomClaimRequiredViolationsDetectHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const adapter = createAdapterFromContext(c);
    const storageSources = await resolveCustomClaimStorageSources(c, tenantId);
    const previewLimit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') || '20')));
    const userRows = (
      await mapWithConcurrency(storageSources.nonPiiDbs, 4, (db) =>
        ensureDatabaseAdapter(db, 'custom-claims-required-violations-core').query<{ id: string }>(
          `SELECT user_id as id
       FROM identity_accounts
       WHERE tenant_id = ?
         AND lifecycle_state = 'active'
         AND user_id IS NOT NULL
       ORDER BY created_at DESC`,
          [tenantId]
        )
      )
    ).flat();

    if (userRows.length === 0) {
      return c.json({
        summary: {
          scanned_users: 0,
          violating_users: 0,
          required_schema_count: 0,
          preview_limit: previewLimit,
        },
        violations: [],
        truncated: false,
      });
    }

    // Every lifecycle change below co-commits its audit (fails closed without DB_ADMIN).
    const lifecycleAudit = await accountLifecycleAuditFromContext(c, 'user.lifecycle_changed', {
      source: 'required_custom_claims',
    });
    const statusResults = await mapWithConcurrency(userRows, 4, async (row) => {
      const accountSources = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId, {
        accountId: `account:${row.id}`,
      });
      return getRequiredCustomClaimViolationStatuses({
        db: accountSources.nonPiiDb,
        schemaDb: storageSources.schemaDb,
        stateDb: accountSources.nonPiiDb,
        dbPii: accountSources.piiDb,
        cache: c.env.SETTINGS || c.env.AUTHRIM_CONFIG || null,
        tenantId,
        userIds: [row.id],
        syncLifecycleState: true,
        lifecycleAudit,
      });
    });
    const violationStatuses = {
      users: statusResults.flatMap((result) => result.users),
      requiredSchemaCount: statusResults[0]?.requiredSchemaCount ?? 0,
    };

    const violatingUsers = violationStatuses.users.filter(
      (user) => user.missingRequiredFields.length > 0
    );
    const previewUsers = violatingUsers.slice(0, previewLimit);
    const previewPiiMap = new Map<string, { email: string | null; name: string | null }>();

    if (previewUsers.length > 0) {
      await mapWithConcurrency(previewUsers, 4, async (user) => {
        const accountSources = await resolveCustomClaimRuntimeSourcesFromEnv(c.env, tenantId, {
          accountId: `account:${user.userId}`,
        });
        const runtimeUsers = new CanonicalRuntimeUserStore({
          coreAdapter: ensureDatabaseAdapter(
            accountSources.nonPiiDb,
            'custom-claims-required-violations-preview-core'
          ),
          piiAdapter: ensureDatabaseAdapter(
            accountSources.piiDb,
            'custom-claims-required-violations-preview-pii'
          ),
          tenantId,
        });
        const runtimeUser = await runtimeUsers.findById(user.userId, { includeInactive: true });
        if (runtimeUser) {
          previewPiiMap.set(user.userId, {
            email: runtimeUser.email,
            name: runtimeUser.name,
          });
        }
      });
    }

    return c.json({
      summary: {
        scanned_users: userRows.length,
        violating_users: violatingUsers.length,
        required_schema_count: violationStatuses.requiredSchemaCount,
        preview_limit: previewLimit,
      },
      violations: previewUsers.map((user) => ({
        user_id: user.userId,
        email: previewPiiMap.get(user.userId)?.email ?? null,
        name: previewPiiMap.get(user.userId)?.name ?? null,
        lifecycle_state: user.lifecycleState,
        missing_required_fields: user.missingRequiredFields.map((field) => ({
          field_key: field.fieldKey,
          label: field.label,
          field_type: field.fieldType,
        })),
      })),
      truncated: violatingUsers.length > previewLimit,
    });
  } catch (error) {
    console.error('Failed to detect required custom-claim violations:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * GET /api/admin/custom-claims/:id
 * Get a single custom claim schema
 */
export async function adminCustomClaimGetHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const id = c.req.param('id')!;
    const storageSources = await resolveCustomClaimStorageSources(c, tenantId);

    const schema = await getCustomClaimSchemaById(adapter, tenantId, id);

    if (!schema) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Get user count for this field
    let userCount = 0;

    if (schema.is_pii) {
      // PII: approximate count
      try {
        userCount = sum(
          await mapWithConcurrency(storageSources.piiDbs, 4, (db) =>
            countUsersWithPiiCustomClaimData(db, tenantId)
          )
        );
      } catch {
        userCount = -1;
      }
    } else {
      userCount = sum(
        await mapWithConcurrency(storageSources.nonPiiDbs, 4, (db) =>
          countUsersWithNonPiiFieldData(db, tenantId, schema.field_key as string)
        )
      );
    }

    const bindings = await resolveFieldUsageBindings(c.env, adapter, tenantId, [
      schema.field_key as string,
    ]);

    return c.json({
      schema: attachFieldUsageBindings([schema], bindings)[0],
      user_count: userCount,
      user_count_approximate: !!schema.is_pii,
    });
  } catch (error) {
    console.error('Failed to get custom claim schema:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * PUT /api/admin/custom-claims/:id
 * Update a custom claim schema (is_pii and field_key are immutable)
 */
export async function adminCustomClaimUpdateHandler(c: AdminContext) {
  let cardinalityFence: {
    adapter: DatabaseAdapter;
    tenantId: string;
    schemaId: string;
  } | null = null;
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const id = c.req.param('id')!;
    const body = await c.req.json();

    // Fetch existing
    const schema = await getCustomClaimSchemaById<Record<string, unknown>>(adapter, tenantId, id);

    if (!schema) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Block updates during operations
    if (schema.operation_status !== 'active') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'operation_status',
          reason: 'Schema is currently being modified. Wait for the operation to complete.',
        },
      });
    }

    // An attribute with the name of a CSV assurance column cannot be made active again: its
    // values would collide with the identity assurance that column carries.
    const reactivating =
      body.is_active !== undefined &&
      !!body.is_active &&
      !(schema.is_active === 1 || schema.is_active === true);
    if (reactivating && ASSURANCE_IMPORT_COLUMNS.includes(String(schema.field_key))) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'is_active',
          reason: `'${String(schema.field_key)}' is a reserved or built-in profile field name`,
        },
      });
    }

    // Block protected field changes for system claims
    if (schema.is_system === 1 || schema.is_system === true) {
      const protectedFields = ['field_key', 'display_label', 'field_type', 'cardinality', 'is_pii'];
      for (const f of protectedFields) {
        if (body[f] !== undefined && body[f] !== schema[f]) {
          return c.json(
            { error: 'forbidden', error_description: `Cannot modify ${f} on system claims` },
            403
          );
        }
      }
    }

    // Making the attribute one users write themselves (on the registration screen) is refused
    // while it decides, through a service group, a group an enabled policy rule names: users
    // would then decide what the rule grants or denies them (as a rule naming such a group is
    // refused on save).
    const isSet = (value: unknown) => value === 1 || value === true || value === '1';
    const requested = body as { show_on_registration?: unknown; registration_required?: unknown };
    const becomesSelfWritable =
      !isSet(schema.show_on_registration) &&
      !isSet(schema.registration_required) &&
      (!!requested.show_on_registration || !!requested.registration_required);
    if (
      becomesSelfWritable &&
      (await fieldDecidesPolicyRuleGroup(adapter, tenantId, `custom.${String(schema.field_key)}`))
    ) {
      return c.json(
        {
          error: 'attribute_decides_policy_rule_group',
          error_description:
            'The attribute decides a service group that carries authorization (a role, a resource permission or a policy rule): it cannot be shown on the registration screen',
        },
        409
      );
    }

    // Block changing is_system via admin API
    if (body.is_system !== undefined) {
      return c.json(
        { error: 'forbidden', error_description: 'is_system flag cannot be changed via admin API' },
        403
      );
    }

    // Reject is_pii changes
    if (body.is_pii !== undefined && (body.is_pii ? 1 : 0) !== schema.is_pii) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'is_pii',
          reason:
            'PII classification cannot be changed after creation. Delete and recreate the schema.',
        },
      });
    }

    // Reject field_key changes (use rename endpoint instead)
    if (body.field_key !== undefined && body.field_key !== schema.field_key) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'field_key',
          reason: 'Use PATCH /api/admin/custom-claims/:id/rename to change the field_key',
        },
      });
    }

    // Validate display_label length
    if (body.display_label !== undefined) {
      if (typeof body.display_label !== 'string' || body.display_label.length === 0) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'display_label', reason: 'display_label must be a non-empty string' },
        });
      }
      if (body.display_label.length > 255) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'display_label',
            reason: 'display_label must be at most 255 characters',
          },
        });
      }
    }

    // Validate description length
    if (body.description !== undefined && body.description !== null) {
      if (typeof body.description !== 'string' || body.description.length > 2000) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'description',
            reason: 'description must be a string of at most 2000 characters',
          },
        });
      }
    }

    // Validate field_type if changed
    const fieldType = body.field_type || (schema.field_type as string);
    if (body.field_type && !VALID_FIELD_TYPES.includes(body.field_type as FieldType)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'field_type',
          reason: `Must be one of: ${VALID_FIELD_TYPES.join(', ')}`,
        },
      });
    }

    if (
      body.cardinality !== undefined &&
      !VALID_CARDINALITIES.includes(body.cardinality as Cardinality)
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'cardinality',
          reason: `Must be one of: ${VALID_CARDINALITIES.join(', ')}`,
        },
      });
    }

    const existingCardinality = schema.cardinality === 'multi' ? 'multi' : 'single';
    const cardinalityChanging =
      body.cardinality !== undefined && body.cardinality !== existingCardinality;

    // Validate validation_rules (pre-serialize for size check + reuse)
    const validationRules = body.validation_rules !== undefined ? body.validation_rules : undefined;
    let validationRulesJson: string | null | undefined;
    // The rules as they will be stored (normalized), when this update sets them.
    let nextRules: unknown;
    if (validationRules !== undefined && validationRules !== null) {
      const rulesCheck = validateValidationRules(fieldType as FieldType, validationRules);
      if (!rulesCheck.valid) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'validation_rules', reason: rulesCheck.error! },
        });
      }
      nextRules = rulesCheck.rules ?? validationRules;
      // Measured as stored: normalized, in UTF-8 bytes.
      validationRulesJson = JSON.stringify(nextRules);
      const limit = rulesSizeLimit(String(fieldType));
      if (jsonBytes(validationRulesJson) > limit) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'validation_rules',
            reason: `validation_rules JSON must be at most ${limit / 1024}KB`,
          },
        });
      }
    } else if (validationRules === null) {
      validationRulesJson = null;
      nextRules = null;
    } else if (fieldType !== schema.field_type) {
      // A new type with the stored rules: they must suit it, as rules given with it would.
      const stored = parseStoredRules(schema.validation_rules);
      const rulesCheck = validateValidationRules(fieldType as FieldType, stored);
      if (!rulesCheck.valid) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'validation_rules', reason: rulesCheck.error! },
        });
      }
    }

    // An enum's choices cannot leave out values users hold: those values would no longer be
    // allowed. This covers removing a choice, constraining an enum that allowed any value, and
    // making an attribute an enum. Encrypted values cannot be read by value, so any holder of the
    // attribute refuses narrower choices.
    const typeChanging = fieldType !== schema.field_type;
    if (fieldType === 'enum' && (validationRules !== undefined || typeChanging)) {
      const storedRules = parseStoredRules(schema.validation_rules);
      const allowed = enumValuesOf(validationRules !== undefined ? nextRules : storedRules);
      const before = schema.field_type === 'enum' ? enumValuesOf(storedRules) : [];
      const kept = new Set(allowed);
      // No values means any value; narrower is "some value allowed before is not now".
      const narrower =
        allowed.length > 0 && (before.length === 0 || before.some((value) => !kept.has(value)));
      if (narrower) {
        const refusal = await enumValuesInUse(
          c,
          tenantId,
          String(schema.field_key),
          allowed,
          existingCardinality,
          schema.is_pii === 1 || schema.is_pii === true
        );
        if (refusal) return refusal;
      }
    }

    // Validate required_scopes (pre-serialize for reuse)
    let requiredScopesJson: string | null | undefined;
    if (body.required_scopes !== undefined && body.required_scopes !== null) {
      if (!Array.isArray(body.required_scopes)) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'required_scopes', reason: 'Must be an array of strings' },
        });
      }
      if (body.required_scopes.length > 50) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'required_scopes',
            reason: 'required_scopes must have at most 50 items',
          },
        });
      }
      if (!body.required_scopes.every((s: unknown) => typeof s === 'string' && s.length > 0)) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'required_scopes',
            reason: 'Each scope must be a non-empty string',
          },
        });
      }
      requiredScopesJson = JSON.stringify(body.required_scopes);
    } else if (body.required_scopes === null) {
      requiredScopesJson = null;
    }

    // Validate scope_mode
    if (body.scope_mode !== undefined && body.scope_mode !== 'all' && body.scope_mode !== 'any') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'scope_mode', reason: "Must be 'all' or 'any'" },
      });
    }

    if (
      body.ui_group_key !== undefined &&
      body.ui_group_key !== null &&
      (typeof body.ui_group_key !== 'string' || !UI_GROUP_KEY_PATTERN.test(body.ui_group_key))
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'ui_group_key',
          reason: 'ui_group_key must be lower-case and at most 64 characters',
        },
      });
    }
    if (
      body.ui_group_label !== undefined &&
      body.ui_group_label !== null &&
      (typeof body.ui_group_label !== 'string' || body.ui_group_label.length > 100)
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'ui_group_label',
          reason: 'ui_group_label must be a string of at most 100 characters',
        },
      });
    }
    if (body.examples_json !== undefined && body.examples_json !== null) {
      const normalizedExamples = normalizeExamplesJson(body.examples_json);
      if (!normalizedExamples.valid) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'examples_json', reason: normalizedExamples.reason },
        });
      }
      body.examples_json = normalizedExamples.value;
    }

    const now = Math.floor(Date.now() / 1000);

    // Build update fields
    const updates: string[] = [];
    const updateParams: unknown[] = [];

    const updateableFields: Record<string, (v: unknown) => unknown> = {
      display_label: (v) => v,
      field_type: (v) => v,
      cardinality: (v) => v,
      is_required: (v) => (v ? 1 : 0),
      is_active: (v) => (v ? 1 : 0),
      scope_mode: (v) => v,
      is_searchable: (v) => (v ? 1 : 0),
      is_exportable: (v) => (v ? 1 : 0),
      is_vc_claim: (v) => (v ? 1 : 0),
      description: (v) => v || null,
      display_order: (v) => v,
      // Registration screen fields (migration 060)
      show_on_registration: (v) => (v ? 1 : 0),
      registration_required: (v) => (v ? 1 : 0),
      registration_order: (v) => v,
      registration_placeholder: (v) => v || null,
      ui_group_key: (v) => v || null,
      ui_group_label: (v) => v || null,
      ui_group_order: (v) => v,
      ui_field_order: (v) => v,
      examples_json: (v) => v || null,
    };

    for (const [key, transform] of Object.entries(updateableFields)) {
      if (body[key] !== undefined) {
        updates.push(`${key} = ?`);
        updateParams.push(transform(body[key]));
      }
    }

    // Handle JSON fields separately (reuse pre-serialized values)
    if (validationRulesJson !== undefined) {
      updates.push('validation_rules = ?');
      updateParams.push(validationRulesJson);
    }

    if (requiredScopesJson !== undefined) {
      updates.push('required_scopes = ?');
      updateParams.push(requiredScopesJson);
    }

    if (body.claim_namespace !== undefined) {
      const nsResult = normalizeNamespace(body.claim_namespace);
      if (!nsResult.valid) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: { field: 'claim_namespace', reason: nsResult.error },
        });
      }
      updates.push('claim_namespace = ?');
      updateParams.push(nsResult.value);
    }

    if (updates.length === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'body', reason: 'No valid fields to update' },
      });
    }

    if (cardinalityChanging) {
      const fenceDetail = JSON.stringify({
        operation: 'cardinality_change',
        from: existingCardinality,
        to: body.cardinality,
        started_at: now,
      });
      const fenceResult = await adapter.execute(
        `UPDATE custom_claim_schemas
            SET operation_status = 'reconfiguring', operation_detail = ?, updated_at = ?
          WHERE id = ?
            AND tenant_id = ?
            AND operation_status = 'active'
            AND cardinality = ?`,
        [fenceDetail, now, id, tenantId, existingCardinality]
      );
      if (fenceResult.rowsAffected !== 1) {
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT, {
          variables: {
            field: 'operation_status',
            reason: 'Schema changed concurrently. Reload it and retry.',
          },
        });
      }
      cardinalityFence = { adapter, tenantId, schemaId: id };
      await invalidateSchemaCache(c, tenantId);

      const storageSources = await resolveCustomClaimStorageSources(c, tenantId);
      const storedUserCount = schema.is_pii
        ? await countPiiFieldAcrossStores(storageSources, tenantId, schema.field_key as string)
        : await countNonPiiFieldAcrossStores(storageSources, tenantId, schema.field_key as string);
      if (storedUserCount > 0) {
        await updateCustomClaimSchemaFields({
          db: adapter,
          tenantId,
          schemaId: id,
          updates: { operation_status: 'active', operation_detail: null, updated_at: now },
          allowedCurrentStatuses: ['reconfiguring'],
        });
        cardinalityFence = null;
        await invalidateSchemaCache(c, tenantId);
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT, {
          variables: {
            field: 'cardinality',
            reason:
              'Cardinality cannot be changed while stored values exist. Remove or migrate the field data first.',
          },
        });
      }

      updates.push('operation_status = ?', 'operation_detail = ?');
      updateParams.push('active', null);
    }

    updates.push('updated_at = ?');
    updateParams.push(now);

    const updatedRows = await updateCustomClaimSchemaFields({
      db: adapter,
      tenantId,
      schemaId: id,
      updates: Object.fromEntries(
        updates.map((clause, index) => [clause.replace(' = ?', ''), updateParams[index]])
      ),
      allowedCurrentStatuses: [cardinalityChanging ? 'reconfiguring' : 'active'],
    });
    if (updatedRows !== 1) {
      throw new Error('custom_claim_schema_update_conflict');
    }
    cardinalityFence = null;

    // Fetch updated schema
    const updated = await getCustomClaimSchemaById(adapter, tenantId, id);

    await recordAdminOperationAudit(asBaseContext(c), {
      action: 'update',
      resourceType: 'custom_claim_schema',
      resourceId: id,
      metadata: {
        changes: Object.keys(body).filter((k) => k !== 'is_pii' && k !== 'field_key'),
      },
    });

    // Record history
    try {
      const historyManager = createHistoryManagerFromContext(c);
      const adminAuth = c.get('adminAuth');
      await historyManager.recordChange({
        schemaId: id,
        tenantId,
        operation: 'update',
        previousSnapshot: schema,
        newSnapshot: updated as Record<string, unknown>,
        actorId: adminAuth?.userId,
        actorType: 'admin',
        changeSource: 'admin_api',
      });
    } catch {
      // History recording failure is non-critical
    }

    await invalidateStatsCache(c, tenantId);
    await invalidateSchemaCache(c, tenantId);

    return c.json({ schema: updated });
  } catch (error) {
    if (cardinalityFence) {
      try {
        await updateCustomClaimSchemaFields({
          db: cardinalityFence.adapter,
          tenantId: cardinalityFence.tenantId,
          schemaId: cardinalityFence.schemaId,
          updates: {
            operation_status: 'active',
            operation_detail: null,
            updated_at: Math.floor(Date.now() / 1000),
          },
          allowedCurrentStatuses: ['reconfiguring'],
        });
        await invalidateSchemaCache(c, cardinalityFence.tenantId);
      } catch {
        // Best effort: the operation remains visible as reconfiguring for operator recovery.
      }
    }
    console.error('Failed to update custom claim schema:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * DELETE /api/admin/custom-claims/:id
 * Delete a custom claim schema with cascade (2-phase)
 */
export async function adminCustomClaimDeleteHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const id = c.req.param('id')!;
    const storageSources = await resolveCustomClaimStorageSources(c, tenantId);

    // Fetch existing
    const schema = await getCustomClaimSchemaById<Record<string, unknown>>(adapter, tenantId, id);

    if (!schema) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Block deletion of system claims
    if (schema.is_system === 1 || schema.is_system === true) {
      return c.json(
        { error: 'forbidden', error_description: 'System claims cannot be deleted' },
        403
      );
    }

    // Block if already in operation
    if (schema.operation_status !== 'active' && schema.operation_status !== 'error') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'operation_status',
          reason: 'Schema is currently being modified',
        },
      });
    }

    const fieldKey = schema.field_key as string;
    const isPii = schema.is_pii as number;
    const fieldUsageBindings = await resolveFieldUsageBindings(c.env, adapter, tenantId, [
      fieldKey,
    ]);
    const blockingUsages = fieldUsageBindings.filter(
      (binding) => binding.protection === 'delete_blocked'
    );
    if (blockingUsages.length > 0) {
      return c.json(
        {
          error: 'field_in_use',
          error_description:
            'This schema field is currently used by Authrim features and cannot be deleted.',
          usage_bindings: blockingUsages,
        },
        409
      );
    }

    // Phase 1: Mark as deleting (CAS: only if still active/error)
    const casRows = await updateCustomClaimSchemaFields({
      db: adapter,
      tenantId,
      schemaId: id,
      updates: {
        operation_status: 'deleting',
        updated_at: Math.floor(Date.now() / 1000),
      },
      allowedCurrentStatuses: ['active', 'error'],
    });
    if (!casRows) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'operation_status',
          reason: 'Schema state changed concurrently. Please retry.',
        },
      });
    }

    try {
      // Phase 2: Delete user data
      if (isPii) {
        const deleteResult = await deleteCustomClaimDataAcrossStores(storageSources, {
          tenantId,
          fieldKey,
          isPii: true,
          piiBatchSize: PII_BATCH_SIZE,
        });

        if (deleteResult.failedUsers > 0) {
          console.warn(
            `PII delete: ${deleteResult.failedUsers} user(s) failed out of ${deleteResult.processedUsers}`
          );
          // Partial failure - transition to error state instead of deleting schema
          await updateCustomClaimSchemaFields({
            db: adapter,
            tenantId,
            schemaId: id,
            updates: {
              operation_status: 'error',
              operation_detail: JSON.stringify({
                operation: 'delete',
                field_key: fieldKey,
                error: `Partial deletion: ${deleteResult.failedUsers} user(s) failed out of ${deleteResult.processedUsers}`,
                failed_users: deleteResult.failedUsers,
                total_processed: deleteResult.processedUsers,
              }),
              updated_at: Math.floor(Date.now() / 1000),
            },
          });
          await invalidateStatsCache(c, tenantId);
          await invalidateSchemaCache(c, tenantId);
          return c.json(
            {
              success: false,
              error: `Partial deletion: ${deleteResult.failedUsers} user(s) failed. Schema marked as error state for retry.`,
            },
            500
          );
        }
      } else {
        await deleteCustomClaimDataAcrossStores(storageSources, {
          tenantId,
          fieldKey,
          isPii: false,
        });
      }

      // Phase 3: Delete schema record (only reached on full success)
      await deleteCustomClaimSchemaById(adapter, tenantId, id);

      await recordAdminOperationAudit(asBaseContext(c), {
        action: 'delete',
        resourceType: 'custom_claim_schema',
        resourceId: id,
        metadata: {
          field_key: fieldKey,
          is_pii: isPii,
        },
      });

      // Record history
      try {
        const historyManager = createHistoryManagerFromContext(c);
        const adminAuth = c.get('adminAuth');
        await historyManager.recordChange({
          schemaId: id,
          tenantId,
          operation: 'delete',
          previousSnapshot: schema,
          newSnapshot: { deleted: true, field_key: fieldKey },
          actorId: adminAuth?.userId,
          actorType: 'admin',
          changeSource: 'admin_api',
        });
      } catch {
        // History recording failure is non-critical
      }

      await invalidateStatsCache(c, tenantId);
      await invalidateSchemaCache(c, tenantId);

      return c.json({ success: true, deleted_id: id });
    } catch (error) {
      // Operation failed - mark as error
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      await updateCustomClaimSchemaFields({
        db: adapter,
        tenantId,
        schemaId: id,
        updates: {
          operation_status: 'error',
          operation_detail: JSON.stringify({
            operation: 'delete',
            field_key: fieldKey,
            error: errorMsg,
          }),
          updated_at: Math.floor(Date.now() / 1000),
        },
      });
      await invalidateStatsCache(c, tenantId);
      await invalidateSchemaCache(c, tenantId);
      console.error('Failed to cascade delete custom claim schema:', error);
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
  } catch (error) {
    console.error('Failed to delete custom claim schema:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * PATCH /api/admin/custom-claims/:id/rename
 * Rename field_key (2-phase with read consistency)
 */
export async function adminCustomClaimRenameHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const id = c.req.param('id')!;
    const body = await c.req.json();
    const storageSources = await resolveCustomClaimStorageSources(c, tenantId);

    const newKey = body.new_field_key;

    if (!newKey || typeof newKey !== 'string') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'new_field_key', reason: 'new_field_key is required' },
      });
    }

    if (!FIELD_KEY_PATTERN.test(newKey)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'new_field_key',
          reason: 'Must be snake_case, start with a letter, and be at most 64 characters',
        },
      });
    }

    if (RESERVED_CLAIM_NAMES.has(newKey)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'new_field_key',
          reason: `'${newKey}' is a reserved or built-in profile field name`,
        },
      });
    }

    // Fetch existing
    const schema = await getCustomClaimSchemaById<Record<string, unknown>>(adapter, tenantId, id);

    if (!schema) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Block renaming of system claims
    if (schema.is_system === 1 || schema.is_system === true) {
      return c.json(
        { error: 'forbidden', error_description: 'System claims cannot be renamed' },
        403
      );
    }

    if (schema.operation_status !== 'active') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'operation_status',
          reason: 'Schema is currently being modified',
        },
      });
    }

    const oldKey = schema.field_key as string;

    if (oldKey === newKey) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'new_field_key',
          reason: 'New field_key is the same as current',
        },
      });
    }

    // Check new key doesn't conflict with existing active schemas
    const conflict = await findActiveCustomClaimSchemaByFieldKey(adapter, tenantId, newKey, {
      excludeSchemaId: id,
    });
    if (conflict) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'new_field_key',
          reason: `An active schema with field_key '${newKey}' already exists`,
        },
      });
    }

    const isPii = schema.is_pii as number;
    const now = Math.floor(Date.now() / 1000);

    // Phase 1: Mark as renaming (CAS: only if still active)
    const casRows = await updateCustomClaimSchemaFields({
      db: adapter,
      tenantId,
      schemaId: id,
      updates: {
        operation_status: 'renaming',
        operation_detail: JSON.stringify({ old_key: oldKey, new_key: newKey }),
        updated_at: now,
      },
      allowedCurrentStatuses: ['active'],
    });
    if (!casRows) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'operation_status',
          reason: 'Schema state changed concurrently. Please retry.',
        },
      });
    }

    try {
      // Phase 2: Migrate user data
      let affectedUsers = 0;
      let failedPiiUsers = 0;

      if (isPii) {
        const renameResult = await renameCustomClaimDataAcrossStores(storageSources, {
          tenantId,
          oldKey,
          newKey,
          isPii: true,
          updatedAt: now,
          piiBatchSize: PII_BATCH_SIZE,
        });
        affectedUsers = renameResult.affectedUsers;
        failedPiiUsers = renameResult.failedUsers;

        if (failedPiiUsers > 0) {
          console.warn(`PII rename: ${failedPiiUsers} user(s) failed`);
          // Partial failure - transition to error state, keep old field_key for consistency
          await updateCustomClaimSchemaFields({
            db: adapter,
            tenantId,
            schemaId: id,
            updates: {
              operation_status: 'error',
              operation_detail: JSON.stringify({
                operation: 'rename',
                old_key: oldKey,
                new_key: newKey,
                error: `Partial rename: ${failedPiiUsers} user(s) failed`,
              }),
              updated_at: Math.floor(Date.now() / 1000),
            },
          });
          await invalidateStatsCache(c, tenantId);
          await invalidateSchemaCache(c, tenantId);
          return c.json(
            {
              success: false,
              error: `Partial rename: ${failedPiiUsers} user(s) failed. Schema marked as error state for retry.`,
            },
            500
          );
        }
      } else {
        const renameResult = await renameCustomClaimDataAcrossStores(storageSources, {
          tenantId,
          oldKey,
          newKey,
          isPii: false,
        });
        affectedUsers = renameResult.affectedUsers;
      }

      // Phase 3: Atomic update - switch field_key, increment version, restore status (only on full success)
      await updateCustomClaimSchemaFields({
        db: adapter,
        tenantId,
        schemaId: id,
        updates: {
          field_key: newKey,
          operation_status: 'active',
          operation_detail: null,
          updated_at: Math.floor(Date.now() / 1000),
        },
        allowedCurrentStatuses: ['renaming'],
        incrementSchemaVersion: true,
      });

      await recordAdminOperationAudit(asBaseContext(c), {
        action: 'update',
        resourceType: 'custom_claim_schema',
        resourceId: id,
        metadata: {
          action: 'rename',
          old_key: oldKey,
          new_key: newKey,
          affected_users: affectedUsers,
        },
      });

      await invalidateStatsCache(c, tenantId);
      await invalidateSchemaCache(c, tenantId);

      // Fetch updated schema
      const updated = await getCustomClaimSchemaById(adapter, tenantId, id);

      // Record history
      try {
        const historyManager = createHistoryManagerFromContext(c);
        const adminAuth = c.get('adminAuth');
        await historyManager.recordChange({
          schemaId: id,
          tenantId,
          operation: 'rename',
          previousSnapshot: schema,
          newSnapshot: updated as Record<string, unknown>,
          actorId: adminAuth?.userId,
          actorType: 'admin',
          changeSource: 'admin_api',
        });
      } catch {
        // History recording failure is non-critical
      }

      return c.json({
        schema: updated,
        affected_users: affectedUsers,
        old_key: oldKey,
        new_key: newKey,
      });
    } catch (error) {
      // Operation failed - mark as error (field_key remains old_key for read consistency)
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      await updateCustomClaimSchemaFields({
        db: adapter,
        tenantId,
        schemaId: id,
        updates: {
          operation_status: 'error',
          operation_detail: JSON.stringify({
            operation: 'rename',
            old_key: oldKey,
            new_key: newKey,
            error: errorMsg,
          }),
          updated_at: Math.floor(Date.now() / 1000),
        },
      });
      await invalidateStatsCache(c, tenantId);
      await invalidateSchemaCache(c, tenantId);
      console.error('Failed to rename custom claim schema:', error);
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }
  } catch (error) {
    console.error('Failed to rename custom claim schema:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/custom-claims/:id/retry
 * Retry a failed operation (error state recovery)
 */
export async function adminCustomClaimRetryHandler(c: AdminContext) {
  try {
    const adapter = createAdapterFromContext(c);
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const id = c.req.param('id')!;
    const storageSources = await resolveCustomClaimStorageSources(c, tenantId);

    // Fetch existing
    const schema = await getCustomClaimSchemaById<Record<string, unknown>>(adapter, tenantId, id);

    if (!schema) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    if (schema.operation_status !== 'error') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: {
          field: 'operation_status',
          reason: 'Only schemas in error state can be retried',
        },
      });
    }

    // Parse operation detail
    let detail: Record<string, unknown> = {};
    try {
      detail = JSON.parse(schema.operation_detail as string);
    } catch {
      // If detail is unparseable, reset to active
      await updateCustomClaimSchemaFields({
        db: adapter,
        tenantId,
        schemaId: id,
        updates: {
          operation_status: 'active',
          operation_detail: null,
          updated_at: Math.floor(Date.now() / 1000),
        },
      });
      await invalidateStatsCache(c, tenantId);
      await invalidateSchemaCache(c, tenantId);
      return c.json({ success: true, action: 'reset_to_active' });
    }

    const operation = detail.operation as string;

    if (operation === 'delete') {
      // Re-run delete by calling the delete handler logic
      // First reset to active, then the user can retry delete
      await updateCustomClaimSchemaFields({
        db: adapter,
        tenantId,
        schemaId: id,
        updates: {
          operation_status: 'active',
          operation_detail: null,
          updated_at: Math.floor(Date.now() / 1000),
        },
      });

      await recordAdminOperationAudit(asBaseContext(c), {
        action: 'update',
        resourceType: 'custom_claim_schema',
        resourceId: id,
        metadata: {
          action: 'retry_reset',
          original_operation: 'delete',
        },
      });
      await invalidateStatsCache(c, tenantId);
      await invalidateSchemaCache(c, tenantId);

      return c.json({
        success: true,
        action: 'reset_to_active',
        message: 'Schema reset to active state. You can now retry the delete operation.',
      });
    }

    if (operation === 'rename') {
      const oldKey = detail.old_key as string;
      const newKey = detail.new_key as string;

      if (!oldKey || !newKey) {
        await updateCustomClaimSchemaFields({
          db: adapter,
          tenantId,
          schemaId: id,
          updates: {
            operation_status: 'active',
            operation_detail: null,
            updated_at: Math.floor(Date.now() / 1000),
          },
        });
        await invalidateStatsCache(c, tenantId);
        await invalidateSchemaCache(c, tenantId);
        return c.json({ success: true, action: 'reset_to_active' });
      }

      // Re-attempt rename
      const isPii = schema.is_pii as number;
      const now = Math.floor(Date.now() / 1000);

      const retryRows = await updateCustomClaimSchemaFields({
        db: adapter,
        tenantId,
        schemaId: id,
        updates: {
          operation_status: 'renaming',
          updated_at: now,
        },
        allowedCurrentStatuses: ['error'],
      });
      if (!retryRows) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
          variables: {
            field: 'operation_status',
            reason: 'Schema state changed concurrently. Please retry.',
          },
        });
      }

      try {
        let affectedUsers = 0;

        if (isPii) {
          const renameResult = await renameCustomClaimDataAcrossStores(storageSources, {
            tenantId,
            oldKey,
            newKey,
            isPii: true,
            updatedAt: now,
            piiBatchSize: PII_BATCH_SIZE,
          });
          affectedUsers = renameResult.affectedUsers;
          const failedRetryUsers = renameResult.failedUsers;

          if (failedRetryUsers > 0) {
            console.warn(`PII rename retry: ${failedRetryUsers} user(s) failed`);
            // Partial failure - keep error state
            await updateCustomClaimSchemaFields({
              db: adapter,
              tenantId,
              schemaId: id,
              updates: {
                operation_status: 'error',
                operation_detail: JSON.stringify({
                  operation: 'rename',
                  old_key: oldKey,
                  new_key: newKey,
                  error: `Retry partial failure: ${failedRetryUsers} user(s) failed`,
                  retry_failed: true,
                }),
                updated_at: Math.floor(Date.now() / 1000),
              },
            });
            await invalidateStatsCache(c, tenantId);
            await invalidateSchemaCache(c, tenantId);
            return c.json(
              {
                success: false,
                error: `Retry partial failure: ${failedRetryUsers} user(s) failed. Schema remains in error state.`,
              },
              500
            );
          }
        } else {
          // Non-PII: Check remaining records to distinguish "all migrated" from "nothing to do"
          const remainingCount = await countNonPiiFieldAcrossStores(
            storageSources,
            tenantId,
            oldKey
          );

          if (remainingCount > 0) {
            const renameResult = await renameCustomClaimDataAcrossStores(storageSources, {
              tenantId,
              oldKey,
              newKey,
              isPii: false,
              updatedAt: now,
            });
            affectedUsers = renameResult.affectedUsers;
          }
          // remainingCount === 0 means already fully migrated (idempotent success)
        }

        // Atomic update
        await updateCustomClaimSchemaFields({
          db: adapter,
          tenantId,
          schemaId: id,
          updates: {
            field_key: newKey,
            operation_status: 'active',
            operation_detail: null,
            updated_at: Math.floor(Date.now() / 1000),
          },
          allowedCurrentStatuses: ['renaming'],
          incrementSchemaVersion: true,
        });

        await recordAdminOperationAudit(asBaseContext(c), {
          action: 'update',
          resourceType: 'custom_claim_schema',
          resourceId: id,
          metadata: {
            action: 'retry_rename_success',
            old_key: oldKey,
            new_key: newKey,
            affected_users: affectedUsers,
          },
        });

        await invalidateStatsCache(c, tenantId);
        await invalidateSchemaCache(c, tenantId);

        const updated = await getCustomClaimSchemaById(adapter, tenantId, id);

        try {
          const historyManager = createHistoryManagerFromContext(c);
          const adminAuth = c.get('adminAuth');
          await historyManager.recordChange({
            schemaId: id,
            tenantId,
            operation: 'rename',
            previousSnapshot: schema,
            newSnapshot: updated as Record<string, unknown>,
            actorId: adminAuth?.userId,
            actorType: 'admin',
            changeSource: 'admin_api',
          });
        } catch {
          // History recording failure is non-critical
        }

        return c.json({
          success: true,
          action: 'rename_completed',
          schema: updated,
          affected_users: affectedUsers,
        });
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        await updateCustomClaimSchemaFields({
          db: adapter,
          tenantId,
          schemaId: id,
          updates: {
            operation_status: 'error',
            operation_detail: JSON.stringify({
              operation: 'rename',
              old_key: oldKey,
              new_key: newKey,
              error: errorMsg,
              retry_failed: true,
            }),
            updated_at: Math.floor(Date.now() / 1000),
          },
        });
        await invalidateStatsCache(c, tenantId);
        await invalidateSchemaCache(c, tenantId);
        console.error('Retry rename failed:', error);
        return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
      }
    }

    // Unknown operation - reset to active
    await updateCustomClaimSchemaFields({
      db: adapter,
      tenantId,
      schemaId: id,
      updates: {
        operation_status: 'active',
        operation_detail: null,
        updated_at: Math.floor(Date.now() / 1000),
      },
    });
    await invalidateStatsCache(c, tenantId);
    await invalidateSchemaCache(c, tenantId);

    return c.json({ success: true, action: 'reset_to_active' });
  } catch (error) {
    console.error('Failed to retry custom claim operation:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// =============================================================================
// History Endpoints
// =============================================================================

/**
 * GET /api/admin/custom-claims/:schemaId/history
 * List version history for a schema
 */
export async function adminCustomClaimHistoryListHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const schemaId = c.req.param('schemaId')!;
    const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), 100);
    const offset = parseInt(c.req.query('offset') || '0', 10);

    const historyManager = createHistoryManagerFromContext(c);
    const result = await historyManager.listVersions(tenantId, schemaId, limit, offset);

    return c.json(result);
  } catch (error) {
    console.error('Failed to list schema history:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * GET /api/admin/custom-claims/:schemaId/history/:version
 * Get specific version details
 */
export async function adminCustomClaimHistoryVersionHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const schemaId = c.req.param('schemaId')!;
    const version = parseInt(c.req.param('version')!, 10);

    if (!Number.isFinite(version) || version < 1) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_FORMAT, {
        variables: { field: 'version', reason: 'Must be a positive integer' },
      });
    }

    const historyManager = createHistoryManagerFromContext(c);
    const entry = await historyManager.getVersion(tenantId, schemaId, version);

    if (!entry) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    return c.json({ history: entry });
  } catch (error) {
    console.error('Failed to get schema history version:', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
