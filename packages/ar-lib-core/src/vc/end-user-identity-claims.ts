/**
 * The claims of an end user's identity credential (`AuthrimIdentityCredential`): exactly four,
 * each selectively disclosable, read from the canonical identity graph.
 *
 * `email` is only included when it is verified. The projection's own `email_verified` is not
 * enough for that: the projection takes the profile's email first and only falls back to a
 * contact's, so with a profile email the flag stays 0 even when a verified contact holds the same
 * address, and it would say 1 for a contact that holds another address. So the contacts are read
 * here, selected as the projection selects them, and the email counts as verified only when a
 * verified email contact resolves to the same address.
 */
import type { DatabaseAdapter } from '../db/adapter';
import type { ContactPointRow } from '../repositories/identity/canonical-identity';
import {
  CanonicalRuntimeUserProjectionRepository,
  CanonicalSensitiveValueResolver,
  selectContactsForAccount,
  type CanonicalRuntimeValueResolver,
} from '../repositories/identity/canonical-runtime-user-projection';

export const END_USER_IDENTITY_CLAIM_NAMES = [
  'given_name',
  'family_name',
  'email',
  'birthdate',
] as const;

export type EndUserIdentityClaimName = (typeof END_USER_IDENTITY_CLAIM_NAMES)[number];

export type EndUserIdentityClaims = Partial<Record<EndUserIdentityClaimName, string>>;

export interface BuildEndUserIdentityClaimsInput {
  /** The database holding the canonical identity tables (identity_accounts, contact_points). */
  accountCoreAdapter: DatabaseAdapter;
  /** The PII database; the sensitive-value resolver reads from it. One of this or valueResolver. */
  piiAdapter?: DatabaseAdapter;
  valueResolver?: CanonicalRuntimeValueResolver;
  tenantId: string;
  userId: string;
}

/** What the account row says; whether it may be issued to is the eligibility step's decision. */
export interface EndUserIdentityAccountState {
  accountId: string;
  subjectId: string;
  accountType: string;
  registrationState: string;
  lifecycleState: string;
  /** The projection's own flag: the account and its subject are both active. */
  active: boolean;
}

export type EndUserIdentityClaimsResult =
  | { found: false }
  | ({
      found: true;
      claims: EndUserIdentityClaims;
      /** Sorted names of the claims that have a non-empty value (and, for email, are verified). */
      includedClaims: EndUserIdentityClaimName[];
    } & EndUserIdentityAccountState);

function hasValue(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Emails are compared trimmed and lower-cased: the canonical write path (normalizeEmail in
 * canonical-runtime-user-store) stores and looks up addresses that way, so the same address in
 * another case is the same address here too.
 */
function normalizeEmailForComparison(value: string): string {
  return value.trim().toLowerCase();
}

export async function buildEndUserIdentityClaims(
  input: BuildEndUserIdentityClaimsInput
): Promise<EndUserIdentityClaimsResult> {
  const resolver =
    input.valueResolver ??
    (input.piiAdapter ? new CanonicalSensitiveValueResolver(input.piiAdapter) : null);
  if (!resolver) throw new Error('end_user_identity_claims_resolver_required');

  const repository = new CanonicalRuntimeUserProjectionRepository(
    input.accountCoreAdapter,
    input.tenantId,
    resolver
  );
  const projection = await repository.findByLegacyUserId(input.userId, {
    claimNames: [...END_USER_IDENTITY_CLAIM_NAMES],
    includeInactive: true,
  });
  if (!projection) return { found: false };

  const claims: EndUserIdentityClaims = {};
  if (hasValue(projection.given_name)) claims.given_name = projection.given_name;
  if (hasValue(projection.family_name)) claims.family_name = projection.family_name;
  if (hasValue(projection.birthdate)) claims.birthdate = projection.birthdate;
  if (hasValue(projection.email) && (await isVerifiedEmail(input, resolver, projection))) {
    claims.email = projection.email;
  }

  const includedClaims = END_USER_IDENTITY_CLAIM_NAMES.filter(
    (name) => claims[name] !== undefined
  ).sort();
  return {
    found: true,
    claims,
    includedClaims,
    accountId: projection.account_id,
    subjectId: projection.subject_id,
    accountType: projection.account_type,
    registrationState: projection.registration_state,
    lifecycleState: projection.lifecycle_state,
    active: projection.active === 1,
  };
}

async function isVerifiedEmail(
  input: BuildEndUserIdentityClaimsInput,
  resolver: CanonicalRuntimeValueResolver,
  projection: { email: string | null; subject_id: string; account_id: string }
): Promise<boolean> {
  const subjectContacts = await input.accountCoreAdapter.query<ContactPointRow>(
    `SELECT *
       FROM contact_points
      WHERE subject_id = ? AND tenant_id = ? AND lifecycle_state = 'active'
      ORDER BY is_primary DESC, created_at ASC`,
    [projection.subject_id, input.tenantId]
  );
  const verifiedEmails = selectContactsForAccount(subjectContacts, projection.account_id).filter(
    (contact) => contact.contact_type === 'email' && contact.verification_state === 'verified'
  );
  const wanted = normalizeEmailForComparison(projection.email ?? '');
  for (const contact of verifiedEmails) {
    const value = await resolver.resolveValue(contact.value_storage_ref ?? '', {
      tenantId: input.tenantId,
      subjectId: projection.subject_id,
      accountId: projection.account_id,
      contactType: contact.contact_type,
    });
    if (typeof value === 'string' && normalizeEmailForComparison(value) === wanted) return true;
  }
  return false;
}
