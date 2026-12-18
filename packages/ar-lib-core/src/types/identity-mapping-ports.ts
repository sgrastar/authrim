/**
 * Platform-neutral ports for what the sign-in path reads of identity mapping and named profiles,
 * and the one thing it writes (a mapping failure, counted for review), for runtimes that have no
 * Admin database binding (`DB_ADMIN`). On Cloudflare these members are absent and the services
 * read and write `DB_ADMIN` as before.
 *
 * Types only, and no database type in any surface: an implementation may sit on any store, as
 * long as each read answers what the `DB_ADMIN` reader answers for the same rows. Every operation
 * carries the tenant it is for. A read that cannot be made throws; it never answers "none" in
 * place of an error. Introspection reads its Resource Server profile and mapping through the last
 * two members.
 */
import type { DestinationProfileConsentDescriptor } from '../services/destination-profile-consent';
import type { RuntimeIdentityMappingBinding } from '../services/identity-mapping-runtime-resolver';
import type { IdentityMappingTier } from '../services/identity-mapping-set-binding';
import type { IdentifierException } from '../services/mapped-identifiers';
import type { RecordIdentityMappingFailureInput } from '../services/identity-mapping-failures';
import type { ProfileOverride } from '../repositories/admin/authentication-method-profile';
import type { PlatformProfile, PlatformProfileKind } from '../repositories/admin/platform-profile';

export interface IdentityMappingBindingRequest {
  /** The tenant the call is for (an activation's scope is matched against it). */
  tenantId: string;
  /** The Mapping Set the selection named; its owner (the tenant or the platform) is read from it. */
  setId: string;
  tier: IdentityMappingTier;
  /** The version the app pinned, if any. */
  versionId?: string;
  clientId?: string;
}

export interface IdentityMappingReadPorts {
  /**
   * The binding of an OIDC (`op`) Mapping Set, with the checks `loadMappingBindingBySetId` makes:
   * throws `IdentityMappingResolutionError` (`set_missing`, `set_inactive`,
   * `destination_profile_invalid`, `admin_database_unavailable`) or
   * `RuntimeIdentityMappingOwnerError`. Any other error is taken as the read being unavailable.
   */
  loadBinding(input: IdentityMappingBindingRequest): Promise<RuntimeIdentityMappingBinding>;
  /**
   * The active destination version of an active destination profile `profileId` owned by
   * `tenantId` or by the platform, as `loadDestinationProfileConsentDescriptor` reads it; null
   * when there is none (or it is neither OIDC nor SAML).
   */
  loadDestinationProfile(input: {
    tenantId: string;
    profileId: string;
  }): Promise<DestinationProfileConsentDescriptor | null>;
  /** The identifier an administrator stored for the account and audience in `store`, or null. */
  lookupStoredIdentifier(input: {
    tenantId: string;
    store: string;
    audience: string;
    accountId: string;
  }): Promise<string | null>;
  /** The value an administrator imported for the account into identifier source `source`, or null. */
  lookupSourceValue(input: {
    tenantId: string;
    source: string;
    accountId: string;
  }): Promise<string | null>;
  /** What exception list `list` says for the account and audience (`resolveIdentifierException`). */
  lookupException(input: {
    tenantId: string;
    list: string;
    accountId: string;
    audience: string;
  }): Promise<IdentifierException>;
  /**
   * The active Resource Server profile the authenticated client `resourceServerId` owns in the
   * tenant (narrowed to `profileId` when given), as `loadResourceServerDestinationProfileDescriptor`
   * reads it: null when there is none, `DestinationProfileReleaseValidationError`
   * (`destination_profile_ambiguous`) when more than one matches. Absent on a runtime that cannot
   * read it: introspection's extended claims are then unavailable, never left out silently.
   */
  loadResourceServerProfile?(input: {
    tenantId: string;
    resourceServerId: string;
    profileId?: string;
  }): Promise<DestinationProfileConsentDescriptor | null>;
  /**
   * The introspection Mapping Set active for the Resource Server (protocol `introspection`, role
   * `authorization_server`) whose mapping releases into `destinationProfileId`, as
   * `resolveRuntimeIdentityMappingBinding` finds it among the tenant's own activations; null when
   * none is active. Absent: as for `loadResourceServerProfile`.
   */
  loadIntrospectionBinding?(input: {
    tenantId: string;
    resourceServerId: string;
    destinationProfileId: string;
  }): Promise<RuntimeIdentityMappingBinding | null>;
}

export interface IdentityMappingReviewWritePorts {
  /**
   * Count one observed mapping failure (`recordIdentityMappingFailure`). Throws when it could not
   * be counted; the caller decides whether that matters.
   */
  recordFailure(input: RecordIdentityMappingFailureInput): Promise<void>;
}

export interface NamedProfileReadPorts {
  /** The tenant's own profile `id` of `kind` (no platform base), or null. */
  findTenantProfile(input: {
    kind: PlatformProfileKind;
    tenantId: string;
    id: string;
  }): Promise<{ values: Record<string, unknown> } | null>;
  /** The platform profile `id` of `kind`, in any state, or null. */
  findPlatformProfile(input: {
    kind: PlatformProfileKind;
    id: string;
  }): Promise<PlatformProfile | null>;
  /** The tenant's copy of platform profile `platformProfileId`, or null. */
  findTenantOverride(input: {
    kind: PlatformProfileKind;
    tenantId: string;
    platformProfileId: string;
  }): Promise<ProfileOverride | null>;
}
