import type { Env } from '@authrim/ar-lib-core';
import {
  ensureDatabaseAdapter,
  CanonicalRuntimeUserProjectionRepository,
  CanonicalSensitiveValueResolver,
  resolveCustomClaimRuntimeSourcesFromEnv,
  resolveAccountDataContext,
  resolveAccountDataContextByIdentifier,
  resolveTenantMetadataContext,
  resolveSubjectGroupClaims,
  readUserCustomFields,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import type { SAMLAttributeSubject } from '../idp/attributes';

export type SAMLUserInfo = SAMLAttributeSubject;

async function resolveUserStoreAdapters(
  env: Env,
  tenantId: string,
  accountId: string
): Promise<{ coreAdapter: DatabaseAdapter; piiAdapter: DatabaseAdapter | null }> {
  const account = await resolveAccountDataContext(env, { tenantId, accountId });
  return {
    coreAdapter: ensureDatabaseAdapter(account.coreDb, 'saml-user-core'),
    piiAdapter: ensureDatabaseAdapter(account.piiDb, 'saml-user-pii'),
  };
}

/**
 * The store that holds a person's canonical identity: where their assurance evidence lives, read
 * for an IAL requirement or an assurance attribute (and for nothing else).
 */
export async function getSamlUserCoreAdapter(
  env: Env,
  tenantId: string,
  userId: string
): Promise<DatabaseAdapter> {
  const account = await resolveAccountDataContext(env, { tenantId, accountId: userId });
  return ensureDatabaseAdapter(account.coreDb, 'saml-user-core');
}

function createCanonicalProjectionRepository(
  _env: Env,
  tenantId: string,
  coreAdapter: DatabaseAdapter,
  piiAdapter: DatabaseAdapter | null
): CanonicalRuntimeUserProjectionRepository | null {
  if (!piiAdapter) {
    return null;
  }
  return new CanonicalRuntimeUserProjectionRepository(
    coreAdapter,
    tenantId,
    new CanonicalSensitiveValueResolver(piiAdapter)
  );
}

export async function findActiveSamlUserByEmail(
  env: Env,
  tenantId: string,
  email: string
): Promise<{ id: string } | null> {
  let account;
  try {
    account = await resolveAccountDataContextByIdentifier(env, {
      tenantId,
      indexKind: 'email_exact',
      identifier: email,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'account_data_route_not_found') return null;
    throw error;
  }
  const coreAdapter = ensureDatabaseAdapter(account.coreDb, 'saml-user-core');
  const piiAdapter = ensureDatabaseAdapter(account.piiDb, 'saml-user-pii');
  const projectionRepository = createCanonicalProjectionRepository(
    env,
    tenantId,
    coreAdapter,
    piiAdapter
  );
  if (!piiAdapter || !projectionRepository) {
    return null;
  }

  const piiRecord = await piiAdapter.queryOne<{ user_id: string }>(
    `SELECT user_id
       FROM account_pii_records
      WHERE tenant_id = ?
        AND lower(email) = lower(?)
        AND lifecycle_state = 'active'
      LIMIT 1`,
    [tenantId, email]
  );
  if (!piiRecord) {
    return null;
  }

  const projection = await projectionRepository.findByLegacyUserId(piiRecord.user_id);
  return projection?.active ? { id: projection.id } : null;
}

export async function getSamlUserNameIdById(
  env: Env,
  tenantId: string,
  userId: string
): Promise<string | null> {
  const { coreAdapter, piiAdapter } = await resolveUserStoreAdapters(env, tenantId, userId);
  const canonicalProjection = await createCanonicalProjectionRepository(
    env,
    tenantId,
    coreAdapter,
    piiAdapter
  )?.findByLegacyUserId(userId);
  if (canonicalProjection) {
    return canonicalProjection.email;
  }
  return null;
}

export async function getSamlUserInfoById(
  env: Env,
  tenantId: string,
  userId: string
): Promise<SAMLUserInfo | null> {
  const { coreAdapter, piiAdapter } = await resolveUserStoreAdapters(env, tenantId, userId);
  const canonicalProjection = await createCanonicalProjectionRepository(
    env,
    tenantId,
    coreAdapter,
    piiAdapter
  )?.findByLegacyUserId(userId);
  if (canonicalProjection) {
    const memberOf = await getSamlMemberOf(env, tenantId, userId, coreAdapter);
    return {
      id: canonicalProjection.id,
      ...(canonicalProjection.email ? { email: canonicalProjection.email } : {}),
      email_verified: canonicalProjection.email_verified === 1,
      ...(canonicalProjection.name
        ? { name: canonicalProjection.name, display_name: canonicalProjection.name }
        : {}),
      ...(canonicalProjection.given_name ? { given_name: canonicalProjection.given_name } : {}),
      ...(canonicalProjection.family_name ? { family_name: canonicalProjection.family_name } : {}),
      ...(canonicalProjection.preferred_username
        ? { preferred_username: canonicalProjection.preferred_username }
        : {}),
      ...(canonicalProjection.picture ? { picture_url: canonicalProjection.picture } : {}),
      ...(canonicalProjection.locale ? { locale: canonicalProjection.locale } : {}),
      ...(memberOf.length > 0 ? { memberOf } : {}),
      customClaims: await getNonPiiCustomClaims(env, tenantId, userId),
      customFields: parseCustomFields(canonicalProjection.custom_attributes_json),
    };
  }
  return null;
}

/**
 * The keys of the person's effective groups (direct memberships and their ancestors, active
 * only), from the canonical memberships. Left out when they cannot be read.
 */
async function getSamlMemberOf(
  env: Env,
  tenantId: string,
  userId: string,
  account: DatabaseAdapter
): Promise<string[]> {
  try {
    const metadata = await resolveTenantMetadataContext(env, tenantId);
    const groups = await resolveSubjectGroupClaims(
      { metadata: metadata.coreDb, account },
      tenantId,
      userId
    );
    return groups.map((group) => group.key);
  } catch {
    return [];
  }
}

async function getNonPiiCustomClaims(
  env: Env,
  tenantId: string,
  userId: string
): Promise<Record<string, unknown>> {
  try {
    const { nonPiiDb } = await resolveCustomClaimRuntimeSourcesFromEnv(env, tenantId, {
      accountId: userId,
    });
    if (!nonPiiDb) throw new Error('saml_account_route_incomplete');
    const adapter = ensureDatabaseAdapter(nonPiiDb, 'saml-custom-claims');
    const stored = await readUserCustomFields(adapter, tenantId, userId);

    return Object.fromEntries(
      Object.entries(stored).map(([fieldName, entry]) => [
        fieldName,
        parseCustomAttributeValue(entry.value),
      ])
    );
  } catch {
    return {};
  }
}

function parseCustomFields(value: string | null | undefined): Record<string, unknown> {
  if (!value) {
    return {};
  }

  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseCustomAttributeValue(value: string | null): unknown {
  if (value === null) {
    return undefined;
  }

  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
