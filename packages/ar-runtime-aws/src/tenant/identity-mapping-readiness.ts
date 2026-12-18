/**
 * Whether every identity mapping the tenant's sign-ins would release through can be resolved: for
 * each app of the tenant (and for a sign-in that names none), the Mapping Set the selection
 * chooses is read through the tenant's own ports as a release reads it, its Destination Profile
 * resolves (an OIDC one, under the owner the release looks it up under), and every imported salt
 * its identifier steps may use exists, both those the steps name and those their exception lists
 * name. A sign-in whose release would fail on one of these is found here instead, before the
 * tenant serves: the first failure throws AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE.
 *
 * Where the tenant releases extended claims at introspection (`tokens.introspection_extended_claims`),
 * each app's Resource Server profile is read as introspection reads it: one that cannot be read or
 * is ambiguous (more than one active profile for the app) refuses, and so does an introspection
 * mapping that cannot be read, does not release into exactly that profile, or would release a
 * claim the profile does not allow. An app with no active profile is answered the protocol claims
 * alone at introspection, as on Cloudflare, and passes.
 *
 * Reads only: the apps' `identity_mapping` over the Core end-user role, the mapping rows over the
 * mapping reader, the settings over the settings reader, the salts through the key ports.
 */
import {
  assertRuntimeIdentityMappingReleaseSafety,
  PLATFORM_MAPPING_TENANT_ID,
  readTenantImportedIdentifierSalt,
  resolveEffectiveSettings,
  resolveOidcIdentityMappingBinding,
  type Env,
} from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { RuntimeIdentityMappingBinding } from '@authrim/ar-lib-core/services/identity-mapping-runtime-resolver';
import type { DestinationProfileConsentDescriptor } from '@authrim/ar-lib-core/services/destination-profile-consent';

export const AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE =
  'aws_tenant_identity_mapping_dependency_unavailable';

function unavailable(): never {
  throw new Error(AWS_TENANT_IDENTITY_MAPPING_UNAVAILABLE);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The salt names the binding's identifier steps name, and the exception lists they read. */
function identifierStepNeeds(binding: RuntimeIdentityMappingBinding): {
  salts: Set<string>;
  lists: Set<string>;
} {
  const salts = new Set<string>();
  const lists = new Set<string>();
  for (const step of binding.transforms ?? []) {
    if (step.operation !== 'persistent_identifier') continue;
    const parameters = step.parameters ?? {};
    const salt = text(parameters.salt);
    if (salt) salts.add(salt);
    const list = text(parameters.exceptions);
    if (list) lists.add(list);
  }
  return { salts, lists };
}

export async function assertIdentityMappingDependenciesReady(input: {
  env: Env;
  tenantId: string;
  coreDb: DatabaseAdapter;
  mappingReaderDb: DatabaseAdapter;
}): Promise<void> {
  const { env, tenantId } = input;
  const ports = env.IDENTITY_MAPPING_READ_PORTS;
  if (!ports || !env.KEY_RUNTIME_PORTS) unavailable();
  let clients: Array<{ client_id: string; identity_mapping: unknown }>;
  try {
    clients = await input.coreDb.query<{ client_id: string; identity_mapping: unknown }>(
      'SELECT client_id, identity_mapping FROM oauth_clients WHERE tenant_id = ? ORDER BY client_id',
      [tenantId]
    );
  } catch {
    unavailable();
  }
  const bindings = new Map<string, RuntimeIdentityMappingBinding>();
  const selections: Array<{ clientId?: string; selector: unknown }> = [
    { selector: undefined },
    ...clients.map((row) => ({ clientId: row.client_id, selector: row.identity_mapping })),
  ];
  for (const { clientId, selector } of selections) {
    let binding: RuntimeIdentityMappingBinding | null;
    try {
      ({ binding } = await resolveOidcIdentityMappingBinding({
        env,
        tenantId,
        ...(clientId !== undefined ? { clientId } : {}),
        clientSelector: selector,
        fresh: true,
      }));
    } catch {
      unavailable();
    }
    if (binding) bindings.set(`${binding.tenantId}\u0000${binding.fieldMappingVersionId}`, binding);
  }
  const salts = new Set<string>();
  const lists = new Set<string>();
  for (const binding of bindings.values()) {
    // The profile the release reads: under the platform for a platform-owned set, else the
    // tenant's own.
    const owner = binding.tenantId === PLATFORM_MAPPING_TENANT_ID ? binding.tenantId : tenantId;
    const profiles = new Set([
      ...binding.destinationProfileIds,
      ...(binding.destinationProfileId ? [binding.destinationProfileId] : []),
    ]);
    if (profiles.size === 0) unavailable();
    for (const profileId of profiles) {
      let profile;
      try {
        profile = await ports.loadDestinationProfile({ tenantId: owner, profileId });
      } catch {
        unavailable();
      }
      if (!profile || profile.destinationType !== 'oidc') unavailable();
    }
    const needs = identifierStepNeeds(binding);
    for (const salt of needs.salts) salts.add(salt);
    for (const list of needs.lists) lists.add(list);
  }
  // The salts an exception list may switch an identifier to (read as the exception reader reads
  // the list: the tenant's own rows of that list).
  for (const list of lists) {
    let rows: Array<{ salt_name: unknown }>;
    try {
      rows = await input.mappingReaderDb.query<{ salt_name: unknown }>(
        `SELECT DISTINCT salt_name FROM mapped_identifiers
          WHERE tenant_id = ? AND record_kind = 'exception' AND exception_action = 'salt'
            AND scope_name = ?`,
        [tenantId, list]
      );
    } catch {
      unavailable();
    }
    for (const row of rows) {
      const salt = text(row.salt_name);
      if (salt) salts.add(salt);
    }
  }
  for (const salt of salts) {
    let value: string | null;
    try {
      value = await readTenantImportedIdentifierSalt(env, tenantId, salt);
    } catch {
      unavailable();
    }
    if (!value) unavailable();
  }
  await assertIntrospectionProfilesReady(env, tenantId, clients);
}

/** A Destination Profile reference without its id prefix (a mapping may name it either way). */
function bareProfileId(value: string): string {
  return value.startsWith('destination-profile-')
    ? value.slice('destination-profile-'.length)
    : value;
}

async function assertIntrospectionProfilesReady(
  env: Env,
  tenantId: string,
  clients: ReadonlyArray<{ client_id: string }>
): Promise<void> {
  let extendedClaims: boolean;
  try {
    const tokens = await resolveEffectiveSettings(env, 'tokens', { tenantId, fresh: true });
    extendedClaims = tokens['tokens.introspection_extended_claims'] === true;
  } catch {
    unavailable();
  }
  if (!extendedClaims || clients.length === 0) return;
  const ports = env.IDENTITY_MAPPING_READ_PORTS;
  if (!ports?.loadResourceServerProfile || !ports.loadIntrospectionBinding) unavailable();
  for (const { client_id: resourceServerId } of clients) {
    let read: {
      profile: DestinationProfileConsentDescriptor | null;
      binding: RuntimeIdentityMappingBinding | null;
    };
    try {
      const profile = await ports.loadResourceServerProfile({ tenantId, resourceServerId });
      const binding = profile
        ? await ports.loadIntrospectionBinding({
            tenantId,
            resourceServerId,
            destinationProfileId: profile.profileId,
          })
        : null;
      read = { profile, binding };
    } catch {
      unavailable();
    }
    const { profile, binding } = read;
    if (!profile || !binding) continue;
    const targets = new Set(binding.destinationProfileIds.map(bareProfileId));
    if (targets.size !== 1 || !targets.has(bareProfileId(profile.profileId))) unavailable();
    try {
      assertRuntimeIdentityMappingReleaseSafety(binding, profile.fields, true);
    } catch {
      unavailable();
    }
  }
}
