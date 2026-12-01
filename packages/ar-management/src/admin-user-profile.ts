import {
  ClaimValueCaster,
  SchemaLoader,
  UserCustomDataFetcher,
  type CustomClaimSchema,
  type DatabaseSource,
} from '@authrim/ar-lib-core';

/** Schema names are protocol-neutral; the canonical user projection retains its API names. */
export const PROFILE_ALIASES: Readonly<Record<string, string>> = {
  display_name: 'name',
  picture_url: 'picture',
};

export const PROFILE_STRING_FIELDS = [
  'email',
  'name',
  'given_name',
  'family_name',
  'nickname',
  'preferred_username',
  'picture',
  'phone_number',
  'middle_name',
  'profile',
  'website',
  'gender',
  'birthdate',
  'locale',
  'zoneinfo',
  'address_formatted',
  'address_street_address',
  'address_locality',
  'address_region',
  'address_postal_code',
  'address_country',
] as const;

const canonicalFields = new Set<string>([
  ...PROFILE_STRING_FIELDS,
  'email_verified',
  'phone_number_verified',
]);
const readOnlyFields = new Set([
  'id',
  'sub',
  'tenant_id',
  'user_type',
  'registration_state',
  'lifecycle_state',
  'created_at',
  'updated_at',
  'last_login_at',
  'email_verified',
  'phone_number_verified',
]);

export function profileStorageKey(key: string): string {
  return Object.hasOwn(PROFILE_ALIASES, key) ? PROFILE_ALIASES[key] : key;
}

function canonicalValue(user: Record<string, unknown>, key: string): unknown {
  const value = user[key] ?? null;
  return key === 'email_verified' || key === 'phone_number_verified'
    ? value === true || value === 1
    : value;
}

export function isCanonicalProfileKey(key: string): boolean {
  return canonicalFields.has(profileStorageKey(key));
}

export function normalizeProfileInput(input: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...input };
  for (const [alias, key] of Object.entries(PROFILE_ALIASES)) {
    if (!Object.hasOwn(input, alias)) continue;
    if (Object.hasOwn(input, key) && input[key] !== input[alias]) {
      throw new Error('profile_alias_conflict');
    }
    normalized[key] = input[alias];
    delete normalized[alias];
  }
  return normalized;
}

function profileValidationRules(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('profile_schema_rules_unreadable');
  }
  return parsed as Record<string, unknown>;
}

export async function readAdminUserProfile(input: {
  schemaDb: DatabaseSource;
  core: DatabaseSource;
  pii: DatabaseSource;
  tenantId: string;
  userId: string;
  user: Record<string, unknown>;
}) {
  const schemas = await new SchemaLoader(input.schemaDb, null).loadActiveSchemas(input.tenantId);
  const custom = schemas.filter((schema) => !isCanonicalProfileKey(schema.field_key));
  const values = await new UserCustomDataFetcher(input.core, input.pii, { strict: true }).fetch(
    input.tenantId,
    input.userId,
    custom
  );
  const caster = new ClaimValueCaster();
  return {
    fields: schemas.map((schema) => {
      const key = schema.field_key;
      const canonical = isCanonicalProfileKey(key);
      const raw = values.get(key);
      const cast =
        raw === undefined ? null : caster.cast(raw, schema.field_type, schema.cardinality);
      if (cast && !cast.valid) throw new Error('profile_attribute_unreadable');
      return {
        field_key: key,
        display_label: schema.display_label || key,
        field_type: schema.field_type,
        cardinality: schema.cardinality ?? 'single',
        is_required: schema.is_required === 1,
        is_pii: schema.is_pii === 1,
        read_only: readOnlyFields.has(key) || (canonical && schema.cardinality === 'multi'),
        validation_rules: profileValidationRules(schema.validation_rules),
        description: schema.description,
        value: canonical
          ? canonicalValue(input.user, profileStorageKey(key))
          : (cast?.value ?? null),
      };
    }),
  };
}

/** Validate the schema-managed projection of canonical values with the same rules as custom data. */
export function canonicalProfileValues(
  schemas: CustomClaimSchema[],
  user: Record<string, unknown>,
  change: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    schemas
      .filter((schema) => isCanonicalProfileKey(schema.field_key))
      .map((schema) => {
        const key = profileStorageKey(schema.field_key);
        return [
          schema.field_key,
          change[key] !== undefined ? change[key] : canonicalValue(user, key),
        ];
      })
  );
}
