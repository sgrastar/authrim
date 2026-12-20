import type { DatabaseAdapter } from '../db/adapter';
import { ADMIN_CREDENTIAL_CONFIGURATION_ID } from '../types/vc-service';

/**
 * End-user HAIP issuance of the identity credential is built across phase 1A; it stays off
 * everywhere until the whole path (setting, claims, consent, revocation) is in place.
 */
export const END_USER_HAIP_ISSUANCE_AVAILABLE = true;

/**
 * Whether end-user HAIP issuance is available. A function so tests can switch it; wallet scopes and
 * grants (`wallet-grants.ts`) ask this, never the constant.
 */
export function isEndUserHaipIssuanceAvailable(): boolean {
  return END_USER_HAIP_ISSUANCE_AVAILABLE;
}

/** The end-user identity credential: issued over HAIP only. */
export const IDENTITY_CREDENTIAL_CONFIGURATION_ID = 'AuthrimIdentityCredential';
/** The ISO/IEC 18013-5 mDL credential (`mso_mdoc`): issued over HAIP only. */
export const MDL_CREDENTIAL_CONFIGURATION_ID_SETTING = 'org.iso.18013.5.1.mDL';

/**
 * Credential configurations that are never issued through a pre-authorized code. The rule is by
 * configuration id, not by `haipKeyAttestation`: the decision is that these have no
 * pre-authorized path at all.
 */
export const HAIP_ONLY_CREDENTIAL_CONFIGURATION_IDS: ReadonlySet<string> = new Set([
  IDENTITY_CREDENTIAL_CONFIGURATION_ID,
  MDL_CREDENTIAL_CONFIGURATION_ID_SETTING,
  ADMIN_CREDENTIAL_CONFIGURATION_ID,
]);

/**
 * Whether a configuration may be issued over HAIP (the Authrim OP) at all. The end-user identity
 * and mDL credentials stay unavailable until end-user HAIP issuance is turned on (phase 1C),
 * whatever their configuration declares; metadata and the OP credential path both ask this.
 */
export function haipIssuanceAvailable(configurationId: string): boolean {
  if (
    configurationId === IDENTITY_CREDENTIAL_CONFIGURATION_ID ||
    configurationId === MDL_CREDENTIAL_CONFIGURATION_ID_SETTING
  ) {
    return END_USER_HAIP_ISSUANCE_AVAILABLE;
  }
  return true;
}

/** Whether a configuration may still go through the pre-authorized (`/vci`) flow. */
export function preAuthorizedIssuanceAllowed(
  configurationId: string,
  tenantPreAuthorizedEnabled: boolean
): boolean {
  return tenantPreAuthorizedEnabled && !HAIP_ONLY_CREDENTIAL_CONFIGURATION_IDS.has(configurationId);
}

export class CredentialIssuanceSettingsInvalidError extends Error {
  constructor() {
    super('credential_issuance_settings_invalid');
    this.name = 'CredentialIssuanceSettingsInvalidError';
  }
}

/**
 * The tenant switch for pre-authorized (`/vci`) issuance. No row means off: every tenant starts
 * with the `/vci` flow disabled. A row that cannot be read as `{ "enabled": boolean }` throws, so
 * callers refuse instead of guessing.
 */
export async function loadPreAuthorizedIssuanceEnabled(
  adapter: DatabaseAdapter,
  tenantId: string
): Promise<boolean> {
  const row = await adapter.queryOne<{ document_json: string }>(
    `SELECT document_json FROM credential_issuance_settings
      WHERE tenant_id = ? AND setting_kind = 'pre_authorized'`,
    [tenantId]
  );
  if (!row) return false;
  let document: unknown;
  try {
    document = JSON.parse(row.document_json);
  } catch {
    throw new CredentialIssuanceSettingsInvalidError();
  }
  const enabled = (document as { enabled?: unknown } | null)?.enabled;
  if (typeof enabled !== 'boolean') throw new CredentialIssuanceSettingsInvalidError();
  return enabled;
}
