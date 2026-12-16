import type { AccountRegistrationState } from '../../services/guest-lifecycle';
import type { DatabaseAdapter } from '../../db/adapter';
import {
  extractSensitiveFieldFromPiiRecord,
  readAccountPiiRecord,
  type AccountPiiRecordRow,
} from '../pii/account-pii-record';
import {
  isStoredProfileAttributeRef,
  type ContactPointRow,
  type IdentityAccountRow,
  type IdentitySubjectRow,
} from './canonical-identity';

export interface CanonicalRuntimeValueResolver {
  resolveValue(
    valueStorageRef: string,
    context: {
      tenantId: string;
      subjectId: string;
      accountId: string;
      catalogEntryId?: string;
      contactType?: string;
    }
  ): Promise<unknown>;
}

export type CanonicalSensitiveUserField =
  | 'email'
  | 'phone_number'
  | 'name'
  | 'given_name'
  | 'family_name'
  | 'middle_name'
  | 'nickname'
  | 'preferred_username'
  | 'profile'
  | 'picture'
  | 'website'
  | 'gender'
  | 'birthdate'
  | 'zoneinfo'
  | 'locale'
  | 'address_formatted'
  | 'address_street_address'
  | 'address_locality'
  | 'address_region'
  | 'address_postal_code'
  | 'address_country'
  | 'address_json'
  | 'custom_attributes_json';

export interface CanonicalSensitiveValueRefInput {
  tenantId: string;
  userId: string;
  field: CanonicalSensitiveUserField;
}

export interface CanonicalRuntimeUserProjection {
  id: string;
  tenant_id: string;
  subject_id: string;
  account_id: string;
  account_type: string;
  registration_state: AccountRegistrationState;
  lifecycle_state: string;
  status: string;
  suspended_at: number | null;
  suspended_until: number | null;
  locked_at: number | null;
  locked_until: number | null;
  email: string | null;
  email_verified: number;
  name: string | null;
  given_name: string | null;
  family_name: string | null;
  middle_name: string | null;
  nickname: string | null;
  preferred_username: string | null;
  profile: string | null;
  picture: string | null;
  website: string | null;
  gender: string | null;
  birthdate: string | null;
  zoneinfo: string | null;
  locale: string | null;
  phone_number: string | null;
  phone_number_verified: number;
  address_json: string | null;
  password_hash: string | null;
  external_id: string | null;
  last_login_at: number | null;
  active: number;
  custom_attributes_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface CanonicalRuntimeUserProjectionOptions {
  includeInactive?: boolean;
  /**
   * Materialize only these standard user claims (name, email, phone_number, address, ...): the
   * profile and contact values behind other claims are not read (no sensitive-value lookup for
   * them), and custom attributes are left out. The projection is then partial: for a reader that
   * needs only some attributes, such as an identity mapping's sources.
   */
  claimNames?: readonly string[];
}

const PROFILE_ATTRIBUTE_TO_RUNTIME_FIELD: Record<
  string,
  keyof Pick<
    CanonicalRuntimeUserProjection,
    | 'email'
    | 'name'
    | 'given_name'
    | 'family_name'
    | 'middle_name'
    | 'nickname'
    | 'preferred_username'
    | 'profile'
    | 'picture'
    | 'website'
    | 'gender'
    | 'birthdate'
    | 'zoneinfo'
    | 'locale'
    | 'phone_number'
  >
> = {
  email: 'email',
  'field.canonical.email': 'email',
  name: 'name',
  'field.canonical.name': 'name',
  given_name: 'given_name',
  'field.canonical.given_name': 'given_name',
  family_name: 'family_name',
  'field.canonical.family_name': 'family_name',
  middle_name: 'middle_name',
  'field.canonical.middle_name': 'middle_name',
  nickname: 'nickname',
  'field.canonical.nickname': 'nickname',
  preferred_username: 'preferred_username',
  'field.canonical.preferred_username': 'preferred_username',
  profile: 'profile',
  'field.canonical.profile': 'profile',
  picture: 'picture',
  'field.canonical.picture': 'picture',
  website: 'website',
  'field.canonical.website': 'website',
  gender: 'gender',
  'field.canonical.gender': 'gender',
  birthdate: 'birthdate',
  'field.canonical.birthdate': 'birthdate',
  zoneinfo: 'zoneinfo',
  'field.canonical.zoneinfo': 'zoneinfo',
  locale: 'locale',
  'field.canonical.locale': 'locale',
  phone_number: 'phone_number',
  'field.canonical.phone_number': 'phone_number',
};

const ADDRESS_CATALOG_IDS = new Set(['address', 'field.canonical.address']);
const CUSTOM_ATTRIBUTES_CATALOG_IDS = new Set([
  'custom_attributes',
  'custom_attributes_json',
  'field.canonical.custom_attributes',
]);

/** The claims whose value comes from the contacts (with the profile's own email or phone). */
const CONTACT_DERIVED_CLAIMS = [
  'email',
  'email_verified',
  'phone_number',
  'phone_number_verified',
] as const;

/**
 * The contacts a projection reads for an account, out of its subject's contacts (already ordered
 * primary first, then oldest): the account's own contacts, or when it has none, the subject's
 * shared ones (no account). Exported so a reader that needs the contacts themselves selects them
 * the same way.
 */
export function selectContactsForAccount<T extends { account_id: string | null }>(
  subjectContacts: readonly T[],
  accountId: string
): T[] {
  const accountContacts = subjectContacts.filter((contact) => contact.account_id === accountId);
  return accountContacts.length > 0
    ? accountContacts
    : subjectContacts.filter((contact) => contact.account_id === null);
}

const MAX_PARALLEL_SENSITIVE_VALUE_READS = 4;

async function mapInBoundedBatches<T, R>(
  values: readonly T[],
  mapper: (value: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < values.length; offset += MAX_PARALLEL_SENSITIVE_VALUE_READS) {
    results.push(
      ...(await Promise.all(
        values.slice(offset, offset + MAX_PARALLEL_SENSITIVE_VALUE_READS).map(mapper)
      ))
    );
  }
  return results;
}
const CANONICAL_SENSITIVE_REF_SCHEME = 'canonical-sensitive:';
const CANONICAL_SENSITIVE_FIELDS = new Set<string>([
  'email',
  'phone_number',
  'name',
  'given_name',
  'family_name',
  'middle_name',
  'nickname',
  'preferred_username',
  'profile',
  'picture',
  'website',
  'gender',
  'birthdate',
  'zoneinfo',
  'locale',
  'address_formatted',
  'address_street_address',
  'address_locality',
  'address_region',
  'address_postal_code',
  'address_country',
  'address_json',
  'custom_attributes_json',
]);

export function encodeCanonicalSensitiveValueRef(input: CanonicalSensitiveValueRefInput): string {
  if (!CANONICAL_SENSITIVE_FIELDS.has(input.field)) {
    throw new Error('Unsupported canonical sensitive value ref field');
  }
  return `canonical-sensitive://${encodeURIComponent(input.tenantId)}/${encodeURIComponent(
    input.userId
  )}/${encodeURIComponent(input.field)}`;
}

export function decodeCanonicalSensitiveValueRef(
  valueStorageRef: string
): CanonicalSensitiveValueRefInput {
  const parsed = new URL(valueStorageRef);
  if (parsed.protocol !== CANONICAL_SENSITIVE_REF_SCHEME) {
    throw new Error('Unsupported value storage ref scheme');
  }
  const [userId, field, ...extra] = parsed.pathname
    .split('/')
    .filter(Boolean)
    .map((part) => decodeURIComponent(part));
  if (!parsed.hostname || !userId || !field || extra.length > 0) {
    throw new Error('Invalid canonical sensitive value value ref');
  }
  if (!CANONICAL_SENSITIVE_FIELDS.has(field)) {
    throw new Error('Unsupported canonical sensitive value ref field');
  }
  return {
    tenantId: decodeURIComponent(parsed.hostname),
    userId,
    field: field as CanonicalSensitiveUserField,
  };
}

function requireTenantId(tenantId: string): string {
  const normalized = tenantId.trim();
  if (!normalized) {
    throw new Error('CanonicalRuntimeUserProjectionRepository requires tenantId');
  }
  return normalized;
}

function activeClause(includeInactive: boolean | undefined): string {
  return includeInactive ? '' : " AND lifecycle_state = 'active'";
}

function activeAccountClause(includeInactive: boolean | undefined): string {
  return includeInactive
    ? ''
    : " AND lifecycle_state = 'active' AND directory_publication_state = 'active'";
}

function timestampNumber(value: number | string | null | undefined): number {
  const timestamp = typeof value === 'string' ? Number(value) : (value ?? 0);
  if (typeof value === 'string' && (!/^-?\d+$/.test(value) || !Number.isSafeInteger(timestamp))) {
    throw new Error('canonical_projection_timestamp_invalid');
  }
  return timestamp;
}

function unixToIso(value: number | string | null | undefined): string {
  const timestamp = timestampNumber(value);
  const absolute = Math.abs(timestamp);
  const milliseconds =
    absolute < 100_000_000_000
      ? timestamp * 1000
      : absolute < 100_000_000_000_000
        ? timestamp
        : absolute < 100_000_000_000_000_000
          ? timestamp / 1000
          : timestamp / 1_000_000;
  return new Date(milliseconds).toISOString();
}

function parseJson(value: string | null | undefined): unknown {
  if (!value) {
    return null;
  }
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function toStringOrNull(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

function toNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function accountStatusFromMetadata(
  lifecycleState: string,
  metadata: Record<string, unknown>
): string {
  if (typeof metadata.status === 'string' && metadata.status.trim()) {
    return metadata.status;
  }
  if (lifecycleState === 'active') {
    return 'active';
  }
  if (
    lifecycleState === 'suspended' ||
    lifecycleState === 'locked' ||
    lifecycleState === 'deleted'
  ) {
    return lifecycleState;
  }
  return 'inactive';
}

/**
 * Builds the runtime user shape from canonical identity tables.
 *
 * This class is intentionally read-only and does not query users_core/users_pii directly.
 * PII materialization must go through CanonicalRuntimeValueResolver so the cutover can keep
 * canonical identity tables as the runtime source of truth while preserving PII storage boundaries.
 */
export class CanonicalRuntimeUserProjectionRepository {
  private readonly tenantId: string;

  constructor(
    private readonly adapter: DatabaseAdapter,
    tenantId: string,
    private readonly valueResolver: CanonicalRuntimeValueResolver
  ) {
    this.tenantId = requireTenantId(tenantId);
  }

  async findByLegacyUserId(
    legacyUserId: string,
    options?: CanonicalRuntimeUserProjectionOptions
  ): Promise<CanonicalRuntimeUserProjection | null> {
    const canPreloadPii =
      this.valueResolver instanceof CanonicalSensitiveValueResolver &&
      this.mightNeedPiiResolution(options);
    const [account, preloadedPii] = await Promise.all([
      this.adapter.queryOne<IdentityAccountRow>(
        `SELECT *
           FROM identity_accounts
          WHERE user_id = ? AND tenant_id = ?${activeAccountClause(options?.includeInactive)}
          LIMIT 1`,
        [legacyUserId, this.tenantId]
      ),
      canPreloadPii
        ? readAccountPiiRecord(this.valueResolver.getAdapter(), this.tenantId, legacyUserId)
        : Promise.resolve(undefined),
    ]);
    if (!account) {
      // Core account missing or invisible: discard any parallel PII result immediately.
      return null;
    }
    return this.projectAccount(account, options, preloadedPii);
  }

  async findByAccountId(
    accountId: string,
    options?: CanonicalRuntimeUserProjectionOptions
  ): Promise<CanonicalRuntimeUserProjection | null> {
    const derivedUserId = accountId.startsWith('account:')
      ? accountId.slice('account:'.length)
      : null;
    const canPreloadPii =
      derivedUserId !== null &&
      this.valueResolver instanceof CanonicalSensitiveValueResolver &&
      this.mightNeedPiiResolution(options);
    const [account, preloadedPii] = await Promise.all([
      this.adapter.queryOne<IdentityAccountRow>(
        `SELECT *
           FROM identity_accounts
          WHERE id = ? AND tenant_id = ?${activeAccountClause(options?.includeInactive)}
          LIMIT 1`,
        [accountId, this.tenantId]
      ),
      canPreloadPii && derivedUserId
        ? readAccountPiiRecord(this.valueResolver.getAdapter(), this.tenantId, derivedUserId)
        : Promise.resolve(undefined),
    ]);
    if (!account) {
      return null;
    }
    return this.projectAccount(account, options, preloadedPii);
  }

  private mightNeedPiiResolution(options?: CanonicalRuntimeUserProjectionOptions): boolean {
    if (!options?.claimNames) return true;
    const wanted = new Set(options.claimNames);
    if (CONTACT_DERIVED_CLAIMS.some((claim) => wanted.has(claim))) return true;
    if (wanted.has('address')) return true;
    for (const field of Object.values(PROFILE_ATTRIBUTE_TO_RUNTIME_FIELD)) {
      if (wanted.has(field)) return true;
    }
    return false;
  }

  private async projectAccount(
    account: IdentityAccountRow,
    options?: CanonicalRuntimeUserProjectionOptions,
    preloadedPii?: AccountPiiRecordRow | null
  ): Promise<CanonicalRuntimeUserProjection | null> {
    if (!account.primary_subject_id) {
      return null;
    }

    const wanted = options?.claimNames ? new Set(options.claimNames) : null;
    // The contact-derived claims (a value and its verified flag) come from the contacts and the
    // profile's own value together: which of them is used is decided over all the contacts and
    // the profile's email and phone, as in a full projection. So when any of them is asked for,
    // that is resolved the full way; otherwise no contact is read.
    const needsContacts =
      !wanted || CONTACT_DERIVED_CLAIMS.some((claimName) => wanted.has(claimName));
    const [subject, subjectContacts] = await Promise.all([
      this.adapter.queryOne<IdentitySubjectRow>(
        `SELECT *
           FROM identity_subjects
          WHERE id = ? AND tenant_id = ?${activeClause(options?.includeInactive)}
          LIMIT 1`,
        [account.primary_subject_id, this.tenantId]
      ),
      needsContacts
        ? this.adapter.query<ContactPointRow>(
            `SELECT *
               FROM contact_points
              WHERE subject_id = ? AND tenant_id = ?${activeClause(false)}
              ORDER BY is_primary DESC, created_at ASC`,
            [account.primary_subject_id, this.tenantId]
          )
        : Promise.resolve([] as ContactPointRow[]),
    ]);
    if (!subject) {
      return null;
    }

    const resolver =
      preloadedPii !== undefined && this.valueResolver instanceof CanonicalSensitiveValueResolver
        ? this.valueResolver.withScopedRecord(
            this.tenantId,
            account.user_id ?? account.id.replace(/^account:/u, ''),
            preloadedPii
          )
        : this.valueResolver instanceof CanonicalSensitiveValueResolver
          ? this.valueResolver.withRequestCache()
          : this.valueResolver;

    const projection = this.emptyProjection(account, subject);
    await this.applySubjectProfile(projection, subject, account, wanted, resolver);
    await this.applyContactPoints(projection, subject, account, subjectContacts, resolver);
    return projection;
  }

  private emptyProjection(
    account: IdentityAccountRow,
    subject: IdentitySubjectRow
  ): CanonicalRuntimeUserProjection {
    const accountMetadata = parseJson(account.metadata_json);
    const accountMetadataObject =
      accountMetadata && typeof accountMetadata === 'object' && !Array.isArray(accountMetadata)
        ? (accountMetadata as Record<string, unknown>)
        : {};
    return {
      id: account.user_id ?? account.id,
      tenant_id: this.tenantId,
      subject_id: subject.id,
      account_id: account.id,
      account_type: account.account_type,
      registration_state: account.registration_state,
      lifecycle_state: account.lifecycle_state,
      status: accountStatusFromMetadata(account.lifecycle_state, accountMetadataObject),
      suspended_at: account.suspended_at ?? toNumberOrNull(accountMetadataObject.suspended_at),
      suspended_until:
        account.suspended_until ?? toNumberOrNull(accountMetadataObject.suspended_until),
      locked_at: account.locked_at ?? toNumberOrNull(accountMetadataObject.locked_at),
      locked_until: account.locked_until ?? toNumberOrNull(accountMetadataObject.locked_until),
      email: null,
      email_verified: 0,
      name: subject.display_label ?? account.display_label,
      given_name: null,
      family_name: null,
      middle_name: null,
      nickname: null,
      preferred_username: null,
      profile: null,
      picture: null,
      website: null,
      gender: null,
      birthdate: null,
      zoneinfo: subject.zoneinfo ?? null,
      locale: subject.locale ?? null,
      phone_number: null,
      phone_number_verified: 0,
      address_json: null,
      password_hash: account.password_hash ?? toStringOrNull(accountMetadataObject.password_hash),
      external_id: account.external_id ?? toStringOrNull(accountMetadataObject.external_id),
      last_login_at:
        typeof accountMetadataObject.last_login_at === 'number'
          ? accountMetadataObject.last_login_at
          : null,
      active: account.lifecycle_state === 'active' && subject.lifecycle_state === 'active' ? 1 : 0,
      custom_attributes_json: null,
      created_at: unixToIso(account.created_at),
      updated_at: unixToIso(
        Math.max(timestampNumber(account.updated_at), timestampNumber(subject.updated_at))
      ),
    };
  }

  private async applySubjectProfile(
    projection: CanonicalRuntimeUserProjection,
    subject: IdentitySubjectRow,
    account: IdentityAccountRow,
    wanted: ReadonlySet<string> | null,
    resolver: CanonicalRuntimeValueResolver = this.valueResolver
  ): Promise<void> {
    const parsedProfile = parseJson(subject.profile_json);
    const profileRecord =
      parsedProfile && typeof parsedProfile === 'object' && !Array.isArray(parsedProfile)
        ? (parsedProfile as Record<string, unknown>)
        : {};
    const allEntries = Object.entries(profileRecord);
    if (allEntries.length === 0) {
      return;
    }

    const contactDerived =
      wanted !== null && CONTACT_DERIVED_CLAIMS.some((name) => wanted.has(name));
    const entries = wanted
      ? allEntries.filter(([catalogEntryId]) => {
          const field = PROFILE_ATTRIBUTE_TO_RUNTIME_FIELD[catalogEntryId];
          return field
            ? wanted.has(field) ||
                (contactDerived && (field === 'email' || field === 'phone_number'))
            : ADDRESS_CATALOG_IDS.has(catalogEntryId) && wanted.has('address');
        })
      : allEntries;
    const customAttributes: Record<string, unknown> = {};

    const refEntries = entries.filter(([, rawValue]) => isStoredProfileAttributeRef(rawValue));
    const resolvedRefList = await mapInBoundedBatches(
      refEntries,
      async ([catalogEntryId, rawValue]) =>
        [
          catalogEntryId,
          await resolver.resolveValue((rawValue as { $ref: string }).$ref, {
            tenantId: this.tenantId,
            subjectId: subject.id,
            accountId: account.id,
            catalogEntryId,
          }),
        ] as const
    );
    const resolvedRefs = new Map<string, unknown>(resolvedRefList);

    for (const [catalogEntryId, rawValue] of entries) {
      const value = isStoredProfileAttributeRef(rawValue)
        ? resolvedRefs.get(catalogEntryId)
        : rawValue;
      const field = PROFILE_ATTRIBUTE_TO_RUNTIME_FIELD[catalogEntryId];
      if (field) {
        projection[field] = toStringOrNull(value);
      } else if (ADDRESS_CATALOG_IDS.has(catalogEntryId)) {
        projection.address_json =
          value == null ? null : typeof value === 'string' ? value : JSON.stringify(value);
      } else if (CUSTOM_ATTRIBUTES_CATALOG_IDS.has(catalogEntryId)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          Object.assign(customAttributes, value);
        }
      } else {
        customAttributes[catalogEntryId] = value;
      }
    }

    if (Object.keys(customAttributes).length > 0) {
      projection.custom_attributes_json = JSON.stringify(customAttributes);
    }
  }

  private async applyContactPoints(
    projection: CanonicalRuntimeUserProjection,
    subject: IdentitySubjectRow,
    account: IdentityAccountRow,
    subjectContacts: ContactPointRow[],
    resolver: CanonicalRuntimeValueResolver = this.valueResolver
  ): Promise<void> {
    const contacts = selectContactsForAccount(subjectContacts, account.id);

    const values = await mapInBoundedBatches(contacts, (contact) =>
      resolver.resolveValue(contact.value_storage_ref, {
        tenantId: this.tenantId,
        subjectId: subject.id,
        accountId: account.id,
        contactType: contact.contact_type,
      })
    );

    for (const [index, contact] of contacts.entries()) {
      const value = toStringOrNull(values[index]);
      if (contact.contact_type === 'email' && projection.email === null) {
        projection.email = value;
        projection.email_verified = contact.verification_state === 'verified' ? 1 : 0;
      }
      if (contact.contact_type === 'phone' && projection.phone_number === null) {
        projection.phone_number = value;
        projection.phone_number_verified = contact.verification_state === 'verified' ? 1 : 0;
      }
    }
  }
}

export class CanonicalSensitiveValueResolver implements CanonicalRuntimeValueResolver {
  constructor(
    private readonly adapter: DatabaseAdapter,
    private readonly recordCache?: Map<string, Promise<AccountPiiRecordRow | null>>
  ) {}

  getAdapter(): DatabaseAdapter {
    return this.adapter;
  }

  withRequestCache(): CanonicalSensitiveValueResolver {
    return new CanonicalSensitiveValueResolver(this.adapter, new Map());
  }

  withScopedRecord(
    tenantId: string,
    userId: string,
    record: AccountPiiRecordRow | null
  ): CanonicalSensitiveValueResolver {
    const cache = new Map<string, Promise<AccountPiiRecordRow | null>>();
    cache.set(`${tenantId}\0${userId}`, Promise.resolve(record));
    return new CanonicalSensitiveValueResolver(this.adapter, cache);
  }

  async resolveValue(valueStorageRef: string, context: { tenantId: string }): Promise<unknown> {
    const ref = decodeCanonicalSensitiveValueRef(valueStorageRef);
    if (ref.tenantId !== context.tenantId) {
      throw new Error('canonical sensitive value ref tenant mismatch');
    }
    const cacheKey = `${ref.tenantId}\0${ref.userId}`;
    let pending = this.recordCache?.get(cacheKey);
    if (!pending) {
      pending = readAccountPiiRecord(this.adapter, ref.tenantId, ref.userId);
      this.recordCache?.set(cacheKey, pending);
    }
    const row = await pending;
    return extractSensitiveFieldFromPiiRecord(row, ref.field);
  }
}
