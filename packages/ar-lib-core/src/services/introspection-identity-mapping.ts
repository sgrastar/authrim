import { executeTenantMapping } from './mapping-hash';
import type { SourceValueEnvelope } from '@authrim/ar-lib-field-mapping/contract';
import type { DatabaseAdapter } from '../db/adapter';
import type { Env } from '../types/env';
import type { IdentityMappingReadPorts } from '../types/identity-mapping-ports';
import {
  createCustomClaimSchemaResolverFromSources,
  loadFeatureConfig,
} from './custom-claims/resolver';
import { resolveCustomClaimRuntimeSourcesFromEnv } from './custom-claims/runtime-sources';
import {
  filterIntrospectionClaimsByResourceServerProfile,
  filterIntrospectionProtocolEnvelopeClaims,
  isProtectedIdentityMappingDestinationClaim,
  loadResourceServerDestinationProfileDescriptor,
  type DestinationProfileConsentDescriptor,
  type ResourceServerProfileReader,
} from './destination-profile-consent';
import {
  assertRuntimeIdentityMappingReleaseSafety,
  resolveRuntimeIdentityMappingBinding,
  type RuntimeIdentityMappingBinding,
} from './identity-mapping-runtime-resolver';
import { RuntimePortUnavailableError } from '../utils/runtime-ports';

/**
 * What introspection reads of a Resource Server's profile and mapping, for a runtime that does not
 * read them from the Admin database. Each read throws when it cannot be made.
 */
export interface IntrospectionMappingReader extends ResourceServerProfileReader {
  loadIntrospectionBinding(
    tenantId: string,
    resourceServerId: string,
    destinationProfileId: string
  ): Promise<RuntimeIdentityMappingBinding | null>;
}

/** The refusal name when a runtime's mapping ports cannot read introspection's profile. */
export const INTROSPECTION_MAPPING_PORT = 'introspection_identity_mapping';

/**
 * The reader over a runtime's identity mapping ports. A runtime whose ports lack the
 * introspection reads is refused by name (`introspection_identity_mapping_unavailable`) when a
 * read is made, so a tenant with extended claims on is answered "unavailable", never given the
 * protocol claims alone as if it had no profile.
 */
export function introspectionMappingReaderFromPorts(
  ports:
    | Pick<IdentityMappingReadPorts, 'loadResourceServerProfile' | 'loadIntrospectionBinding'>
    | undefined
): IntrospectionMappingReader {
  const required = <T>(member: T | undefined): T => {
    if (!member) throw new RuntimePortUnavailableError(INTROSPECTION_MAPPING_PORT);
    return member;
  };
  return {
    loadResourceServerProfile: async (tenantId, resourceServerId, profileId) =>
      required(ports?.loadResourceServerProfile).call(ports, {
        tenantId,
        resourceServerId,
        ...(profileId !== undefined ? { profileId } : {}),
      }),
    loadIntrospectionBinding: async (tenantId, resourceServerId, destinationProfileId) =>
      required(ports?.loadIntrospectionBinding).call(ports, {
        tenantId,
        resourceServerId,
        destinationProfileId,
      }),
  };
}

/**
 * The introspection binding of `resourceServerId` that releases into `destinationProfileId`, read
 * from the Admin database: the tenant's own activations for protocol `introspection` and role
 * `authorization_server`. A port reading another store answers the same through this function.
 */
export function loadIntrospectionMappingBinding(
  adminAdapter: DatabaseAdapter,
  tenantId: string,
  resourceServerId: string,
  destinationProfileId: string
): Promise<RuntimeIdentityMappingBinding | null> {
  return resolveRuntimeIdentityMappingBinding(adminAdapter, {
    tenantId,
    protocol: 'introspection',
    role: 'authorization_server',
    partnerEntityId: resourceServerId,
    clientId: resourceServerId,
    destinationProfileId,
  });
}

export interface ApplyIntrospectionIdentityMappingInput {
  coreAdapter: DatabaseAdapter;
  /**
   * Where the profile and the mapping are read: the Admin database, or `reader` in its place. One
   * is required; `reader` wins when both are given.
   */
  adminAdapter?: DatabaseAdapter;
  reader?: IntrospectionMappingReader;
  env: Env;
  tenantId: string;
  resourceServerId: string;
  grantedScopes: string[];
  claims: Record<string, unknown>;
  /**
   * The account whose custom attributes the mapping may read, when the token's public sub is not
   * the account id (a pairwise or persistent identifier); null when the subject is not an account.
   * Omitted: the sub.
   */
  subjectAccountId?: string | null;
}

export async function applyIntrospectionIdentityMapping(
  input: ApplyIntrospectionIdentityMappingInput
): Promise<Record<string, unknown>> {
  const envelope = filterIntrospectionProtocolEnvelopeClaims(input.claims);
  const reader = input.reader;
  const adminAdapter = reader ? undefined : requiredAdminAdapter(input.adminAdapter);
  const profileSource = reader ? { profileReader: reader } : { adminAdapter };
  const descriptor: DestinationProfileConsentDescriptor | null = reader
    ? await reader.loadResourceServerProfile(input.tenantId, input.resourceServerId)
    : await loadResourceServerDestinationProfileDescriptor(
        adminAdapter as DatabaseAdapter,
        input.tenantId,
        input.resourceServerId
      );
  if (!descriptor) return envelope;

  const binding = reader
    ? await reader.loadIntrospectionBinding(
        input.tenantId,
        input.resourceServerId,
        descriptor.profileId
      )
    : await loadIntrospectionMappingBinding(
        adminAdapter as DatabaseAdapter,
        input.tenantId,
        input.resourceServerId,
        descriptor.profileId
      );
  if (!binding) {
    return filterIntrospectionClaimsByResourceServerProfile({
      ...profileSource,
      tenantId: input.tenantId,
      resourceServerId: input.resourceServerId,
      profileId: descriptor.profileId,
      grantedScopes: input.grantedScopes,
      claims: envelope,
    });
  }

  const destinationProfileIds = new Set(
    binding.destinationProfileIds.map(normalizeDestinationProfileReference)
  );
  if (
    destinationProfileIds.size !== 1 ||
    !destinationProfileIds.has(normalizeDestinationProfileReference(descriptor.profileId))
  ) {
    throw new IntrospectionIdentityMappingRuntimeError(
      'Introspection identity mapping must reference exactly one matching Destination Profile',
      {
        fieldMappingSetId: binding.fieldMappingSetId,
        fieldMappingVersionId: binding.fieldMappingVersionId,
        resourceServerId: input.resourceServerId,
      }
    );
  }

  assertRuntimeIdentityMappingReleaseSafety(binding, descriptor.fields, true);

  const sourceClaims = await loadMappedIntrospectionSources(input, binding);
  const runtimeResult = await executeTenantMapping(input.env, input.tenantId, {
    catalog: binding.catalog,
    graphRules: binding.graphRules,
    sourceValues: toIntrospectionSourceValues(sourceClaims, binding),
    edges: binding.edges,
    transforms: binding.transforms,
    validationRules: binding.validationRules,
    fieldMappingSet: binding.fieldMappingSet,
    runtimeContext: {
      oidc: {
        clientId: input.resourceServerId,
      },
    },
  });
  if (runtimeResult.status === 'failed') {
    throw new IntrospectionIdentityMappingRuntimeError('Introspection identity mapping failed', {
      fieldMappingSetId: binding.fieldMappingSetId,
      fieldMappingVersionId: binding.fieldMappingVersionId,
      resourceServerId: input.resourceServerId,
    });
  }

  const mappedClaims = { ...envelope };
  const destinationNamespace = binding.destinationNamespace ?? 'introspection.claim';
  for (const value of runtimeResult.values) {
    if (value.sourceRef.side !== 'destination') continue;
    if (value.sourceRef.namespace !== destinationNamespace) continue;
    if (isProtectedIdentityMappingDestinationClaim('introspection.claim', value.sourceRef.path)) {
      continue;
    }
    mappedClaims[value.sourceRef.path] = value.value;
  }

  return filterIntrospectionClaimsByResourceServerProfile({
    ...profileSource,
    tenantId: input.tenantId,
    resourceServerId: input.resourceServerId,
    profileId: descriptor.profileId,
    grantedScopes: input.grantedScopes,
    claims: mappedClaims,
  });
}

function requiredAdminAdapter(adapter: DatabaseAdapter | undefined): DatabaseAdapter {
  if (!adapter) throw new Error('DB_ADMIN is not configured');
  return adapter;
}

function normalizeDestinationProfileReference(value: string): string {
  return value.startsWith('destination-profile-')
    ? value.slice('destination-profile-'.length)
    : value;
}

async function loadMappedIntrospectionSources(
  input: ApplyIntrospectionIdentityMappingInput,
  binding: RuntimeIdentityMappingBinding
): Promise<Record<string, unknown>> {
  const claims = { ...input.claims };
  const subjectId =
    input.subjectAccountId !== undefined
      ? (input.subjectAccountId ?? '')
      : typeof input.claims.sub === 'string'
        ? input.claims.sub
        : '';
  if (!subjectId) return claims;

  const referencedKeys = Array.from(
    new Set(
      binding.edges
        .filter((edge) => edge.sourceRef.side === 'source')
        .map((edge) => edge.sourceRef.path)
        .filter((path) => path && !Object.prototype.hasOwnProperty.call(claims, path))
    )
  );
  if (referencedKeys.length === 0) return claims;

  const featureConfig = await loadFeatureConfig(input.env, input.tenantId);
  if (!featureConfig.enabled || !featureConfig.introspectionEnabled) return claims;
  const sources = await resolveCustomClaimRuntimeSourcesFromEnv(input.env, input.tenantId, {
    accountId: subjectId,
  });
  const resolver = createCustomClaimSchemaResolverFromSources({
    schemaDb: sources.schemaDb,
    nonPiiDb: sources.nonPiiDb,
    piiDb: sources.piiDb,
    cache: input.env.AUTHRIM_CONFIG || null,
    featureConfig,
  });
  const custom = await resolver.resolveFieldValues(input.tenantId, subjectId, referencedKeys);
  return { ...claims, ...custom.claims };
}

function toIntrospectionSourceValues(
  claims: Record<string, unknown>,
  binding: RuntimeIdentityMappingBinding
): SourceValueEnvelope[] {
  const values: SourceValueEnvelope[] = Object.entries(claims).map(([path, value]) => ({
    value,
    sourceRef: { side: 'source', namespace: 'introspection.claim', path },
    metadata: { fieldPath: path },
  }));
  const seen = new Set(
    values.map((value) => `${value.sourceRef.namespace}:${value.sourceRef.path}`)
  );
  for (const edge of binding.edges) {
    if (edge.sourceRef.side !== 'source') continue;
    if (!Object.prototype.hasOwnProperty.call(claims, edge.sourceRef.path)) continue;
    const key = `${edge.sourceRef.namespace}:${edge.sourceRef.path}`;
    if (seen.has(key)) continue;
    values.push({ value: claims[edge.sourceRef.path], sourceRef: edge.sourceRef });
    seen.add(key);
  }
  return values;
}

export class IntrospectionIdentityMappingRuntimeError extends Error {
  constructor(
    message: string,
    readonly details: {
      fieldMappingSetId: string;
      fieldMappingVersionId: string;
      resourceServerId: string;
    }
  ) {
    super(message);
    this.name = 'IntrospectionIdentityMappingRuntimeError';
  }
}
