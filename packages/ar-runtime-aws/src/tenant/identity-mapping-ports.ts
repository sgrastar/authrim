/**
 * The identity mapping ports of an AWS tenant runtime, over its Admin PostgreSQL database:
 *
 * - `createAwsIdentityMappingReadPorts`: the Mapping Set binding, the Destination Profile, stored
 *   identifiers, source values and exception lists, and introspection's Resource Server profile
 *   and mapping, on the connection of
 *   `<admin database>_mapping_reader` (column rights in identity-mapping-grant-columns.ts).
 * - `createAwsIdentityMappingReviewWritePorts`: the mapping failure count, on the connection of
 *   `<admin database>_mapping_review` (one table).
 * - `createAwsNamedProfileReadPorts`: named authentication method and session profiles, on the
 *   settings reader's connection (`<admin database>_settings_reader`, settings documents).
 *
 * Each runs the statements the Cloudflare runtime runs against DB_ADMIN (the shared readers of
 * `@authrim/ar-lib-core`), so both answer the same for the same rows. Each serves one tenant: a
 * call for any other tenant is refused before anything is read. The platform's rows are read
 * only where the shared reader reads them (a platform-owned set or profile).
 */
import {
  createIdentifierExceptionReader,
  createIdentifierSourceReader,
  createNamedProfileReads,
  createStoredIdentifierLookup,
  loadDestinationProfileConsentDescriptor,
  loadIntrospectionMappingBinding,
  loadMappingBindingBySetId,
  loadResourceServerDestinationProfileDescriptor,
  PLATFORM_MAPPING_TENANT_ID,
  recordIdentityMappingFailure,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import type {
  IdentityMappingReadPorts,
  IdentityMappingReviewWritePorts,
  NamedProfileReadPorts,
} from '@authrim/ar-lib-core/types/identity-mapping-ports';

export const IDENTITY_MAPPING_PORT_TENANT_REFUSED = 'aws_identity_mapping_port_tenant_refused';

function served(tenantId: string): (requested: string) => void {
  if (typeof tenantId !== 'string' || tenantId.length === 0)
    throw new Error(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
  return (requested) => {
    if (requested !== tenantId) throw new Error(IDENTITY_MAPPING_PORT_TENANT_REFUSED);
  };
}

/**
 * Reads for `tenantId` over `reader`, the Admin database connection of
 * `<admin database>_mapping_reader`.
 */
export function createAwsIdentityMappingReadPorts(input: {
  tenantId: string;
  reader: DatabaseAdapter;
}): IdentityMappingReadPorts {
  const assertTenant = served(input.tenantId);
  const { reader } = input;
  const ports: IdentityMappingReadPorts = {
    async loadBinding(request) {
      assertTenant(request.tenantId);
      return loadMappingBindingBySetId({
        adapter: reader,
        tenantId: request.tenantId,
        setId: request.setId,
        tier: request.tier,
        protocol: 'oidc',
        role: 'op',
        ...(request.versionId !== undefined ? { versionId: request.versionId } : {}),
        ...(request.clientId !== undefined ? { clientId: request.clientId } : {}),
      });
    },
    async loadDestinationProfile({ tenantId, profileId }) {
      // A platform-owned mapping releases into a platform-owned profile, looked up under the
      // platform; every other lookup is the tenant's own (the reader adds the platform's rows).
      if (tenantId !== PLATFORM_MAPPING_TENANT_ID) assertTenant(tenantId);
      return loadDestinationProfileConsentDescriptor(reader, tenantId, profileId);
    },
    async lookupStoredIdentifier({ tenantId, store, audience, accountId }) {
      assertTenant(tenantId);
      return createStoredIdentifierLookup(reader, tenantId)(store, audience, accountId);
    },
    async lookupSourceValue({ tenantId, source, accountId }) {
      assertTenant(tenantId);
      return createIdentifierSourceReader(reader, tenantId)(source, accountId);
    },
    async lookupException({ tenantId, list, accountId, audience }) {
      assertTenant(tenantId);
      return createIdentifierExceptionReader(reader, tenantId)(list, accountId, audience);
    },
    // A Resource Server profile and its introspection mapping are always the tenant's own.
    async loadResourceServerProfile({ tenantId, resourceServerId, profileId }) {
      assertTenant(tenantId);
      return loadResourceServerDestinationProfileDescriptor(
        reader,
        tenantId,
        resourceServerId,
        profileId
      );
    },
    async loadIntrospectionBinding({ tenantId, resourceServerId, destinationProfileId }) {
      assertTenant(tenantId);
      return loadIntrospectionMappingBinding(
        reader,
        tenantId,
        resourceServerId,
        destinationProfileId
      );
    },
  };
  return Object.freeze(ports);
}

/**
 * The mapping failure count for `tenantId` over `writer`, the Admin database connection of
 * `<admin database>_mapping_review`.
 */
export function createAwsIdentityMappingReviewWritePorts(input: {
  tenantId: string;
  writer: Pick<DatabaseAdapter, 'execute'>;
}): IdentityMappingReviewWritePorts {
  const assertTenant = served(input.tenantId);
  const ports: IdentityMappingReviewWritePorts = {
    async recordFailure(failure) {
      assertTenant(failure.tenantId);
      await recordIdentityMappingFailure(input.writer, failure);
    },
  };
  return Object.freeze(ports);
}

/**
 * Named profile reads for `tenantId` over `settingsReader`, the Admin database connection of
 * `<admin database>_settings_reader`.
 */
export function createAwsNamedProfileReadPorts(input: {
  tenantId: string;
  settingsReader: DatabaseAdapter;
}): NamedProfileReadPorts {
  const assertTenant = served(input.tenantId);
  const reads = {
    method: createNamedProfileReads(input.settingsReader, 'method'),
    session: createNamedProfileReads(input.settingsReader, 'session'),
  };
  const of = (kind: 'method' | 'session') => {
    if (kind !== 'method' && kind !== 'session') throw new Error('aws_named_profile_kind_invalid');
    return reads[kind];
  };
  const ports: NamedProfileReadPorts = {
    async findTenantProfile({ kind, tenantId, id }) {
      assertTenant(tenantId);
      return of(kind).findTenantProfile(tenantId, id);
    },
    async findPlatformProfile({ kind, id }) {
      return of(kind).findPlatformProfile(id);
    },
    async findTenantOverride({ kind, tenantId, platformProfileId }) {
      assertTenant(tenantId);
      return of(kind).findTenantOverride(tenantId, platformProfileId);
    },
  };
  return Object.freeze(ports);
}
