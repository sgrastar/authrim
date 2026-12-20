/**
 * Built-in OpenID4VCI Credential Configurations
 *
 * Single source for issuer metadata, credential issuance and deferred issuance. Every
 * configuration is `dc+sd-jwt`, signed with ES256 and bound to a holder `jwk`.
 *
 * @see https://openid.net/specs/openid-4-verifiable-credential-issuance-1_0.html#appendix-A.3
 */

import {
  ADMIN_CREDENTIAL_CONFIGURATION_ID,
  COSE_ALG_ES256,
  KEY_STORAGE_LEVELS,
  MDL_CREDENTIAL_CONFIGURATION_ID,
  MDL_CREDENTIAL_SCOPE,
  type KeyStorageLevel,
} from '@authrim/ar-lib-core';

export type CredentialSubjectKind = 'end_user' | 'admin';

interface LocalizedName {
  name: string;
  locale: string;
}

export interface CredentialClaimDescriptor {
  path: string[];
  mandatory?: boolean;
  display?: LocalizedName[];
}

export interface CredentialDisplay extends LocalizedName {
  background_color?: string;
  text_color?: string;
}

export interface CredentialConfigurationDefinition {
  id: string;
  /** Credential format: defaults to `dc+sd-jwt`; ISO/IEC 18013-5 configurations use `mso_mdoc`. */
  format?: 'dc+sd-jwt' | 'mso_mdoc';
  /** Verifiable Credential Type (`vct` for `dc+sd-jwt`, or `doctype` for `mso_mdoc`). */
  vct: string;
  /** ISO/IEC 18013-5 doctype (set for `mso_mdoc` configurations). */
  doctype?: string;
  scope: string;
  /** Who a credential of this configuration is issued to. Admin configurations are reserved. */
  subjectKind: CredentialSubjectKind;
  /** Top-level claim names issued as SD-JWT disclosures. */
  selectivelyDisclosableClaims: string[];
  /** Lifetime written to `exp`, in seconds. */
  validitySeconds: number;
  display: CredentialDisplay[];
  claims: CredentialClaimDescriptor[];
  /**
   * HAIP issuance (authorization code flow through the Authrim OP with a wallet attestation): the
   * holder key must be attested with at least this key storage. Absent means the configuration is
   * not offered over that flow.
   */
  haipKeyAttestation?: { requiredKeyStorage: KeyStorageLevel };
}

const DAY_SECONDS = 86_400;

const CONFIGURATIONS: readonly CredentialConfigurationDefinition[] = [
  {
    id: 'AuthrimIdentityCredential',
    vct: 'urn:authrim:credentials:identity:v1',
    scope: 'authrim_identity_credential',
    subjectKind: 'end_user',
    // The default level only: the tenant's `minimumKeyStorage` decides what is accepted
    // (`resolveRequiredKeyStorage`). The configuration is still not issued or listed until
    // `haipIssuanceAvailable` says so.
    haipKeyAttestation: { requiredKeyStorage: 'iso_18045_high' },
    selectivelyDisclosableClaims: ['given_name', 'family_name', 'email', 'birthdate'],
    validitySeconds: 365 * DAY_SECONDS,
    display: [
      {
        name: 'Authrim Identity Credential',
        locale: 'en',
        background_color: '#1E3A8A',
        text_color: '#FFFFFF',
      },
      { name: 'Authrim 本人確認クレデンシャル', locale: 'ja' },
    ],
    claims: [
      {
        path: ['given_name'],
        display: [
          { name: 'Given Name', locale: 'en' },
          { name: '名', locale: 'ja' },
        ],
      },
      {
        path: ['family_name'],
        display: [
          { name: 'Family Name', locale: 'en' },
          { name: '姓', locale: 'ja' },
        ],
      },
      {
        path: ['email'],
        display: [
          { name: 'Email', locale: 'en' },
          { name: 'メールアドレス', locale: 'ja' },
        ],
      },
      {
        path: ['birthdate'],
        display: [
          { name: 'Date of Birth', locale: 'en' },
          { name: '生年月日', locale: 'ja' },
        ],
      },
    ],
  },
  {
    id: 'AuthrimAgeVerification',
    vct: 'urn:authrim:credentials:age-verification:v1',
    scope: 'authrim_age_verification',
    subjectKind: 'end_user',
    selectivelyDisclosableClaims: ['age_over_18', 'age_over_21'],
    validitySeconds: 365 * DAY_SECONDS,
    display: [
      {
        name: 'Age Verification',
        locale: 'en',
        background_color: '#047857',
        text_color: '#FFFFFF',
      },
    ],
    claims: [
      {
        path: ['age_over_18'],
        mandatory: true,
        display: [{ name: 'Age Over 18', locale: 'en' }],
      },
      { path: ['age_over_21'], display: [{ name: 'Age Over 21', locale: 'en' }] },
    ],
  },
  {
    id: ADMIN_CREDENTIAL_CONFIGURATION_ID,
    vct: 'urn:authrim:credentials:admin:v1',
    scope: 'authrim_admin_credential',
    subjectKind: 'admin',
    haipKeyAttestation: { requiredKeyStorage: 'iso_18045_high' },
    selectivelyDisclosableClaims: ['email', 'name'],
    validitySeconds: 30 * DAY_SECONDS,
    display: [
      { name: 'Authrim administrator', locale: 'en' },
      { name: 'Authrim 管理者', locale: 'ja' },
    ],
    claims: [
      {
        path: ['tenant_id'],
        mandatory: true,
        display: [
          { name: 'Tenant', locale: 'en' },
          { name: 'テナント', locale: 'ja' },
        ],
      },
      {
        path: ['name'],
        display: [
          { name: 'Name', locale: 'en' },
          { name: '名前', locale: 'ja' },
        ],
      },
      {
        path: ['email'],
        display: [
          { name: 'Email', locale: 'en' },
          { name: 'メールアドレス', locale: 'ja' },
        ],
      },
    ],
  },
  {
    id: MDL_CREDENTIAL_CONFIGURATION_ID,
    format: 'mso_mdoc',
    vct: 'org.iso.18013.5.1.mDL',
    doctype: 'org.iso.18013.5.1.mDL',
    scope: MDL_CREDENTIAL_SCOPE,
    subjectKind: 'end_user',
    haipKeyAttestation: { requiredKeyStorage: 'iso_18045_high' },
    selectivelyDisclosableClaims: [
      'family_name',
      'given_name',
      'birth_date',
      'issue_date',
      'expiry_date',
      'issuing_country',
      'issuing_authority',
      'document_number',
      'driving_privileges',
      'un_distinguishing_sign',
    ],
    validitySeconds: 365 * DAY_SECONDS,
    display: [
      {
        name: 'Mobile Driving License (mDL)',
        locale: 'en',
        background_color: '#0F172A',
        text_color: '#FFFFFF',
      },
      { name: 'モバイル運転免許証 (mDL)', locale: 'ja' },
    ],
    claims: [
      {
        path: ['org.iso.18013.5.1', 'family_name'],
        mandatory: true,
        display: [{ name: 'Family Name', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'given_name'],
        mandatory: true,
        display: [{ name: 'Given Name', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'birth_date'],
        mandatory: true,
        display: [{ name: 'Date of Birth', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'issue_date'],
        mandatory: true,
        display: [{ name: 'Issue Date', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'expiry_date'],
        mandatory: true,
        display: [{ name: 'Expiry Date', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'issuing_country'],
        mandatory: true,
        display: [{ name: 'Issuing Country', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'issuing_authority'],
        mandatory: true,
        display: [{ name: 'Issuing Authority', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'document_number'],
        mandatory: true,
        display: [{ name: 'Document Number', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'driving_privileges'],
        mandatory: true,
        display: [{ name: 'Driving Privileges', locale: 'en' }],
      },
      {
        path: ['org.iso.18013.5.1', 'un_distinguishing_sign'],
        mandatory: true,
        display: [{ name: 'UN Distinguishing Sign', locale: 'en' }],
      },
    ],
  },
];

const BY_ID = new Map(CONFIGURATIONS.map((configuration) => [configuration.id, configuration]));

/** Signing and proof algorithm actually implemented by the issuer and the proof validator. */
export const VCI_SIGNING_ALGORITHM = 'ES256';

export function listCredentialConfigurations(): readonly CredentialConfigurationDefinition[] {
  return CONFIGURATIONS;
}

export function getCredentialConfiguration(
  id: string | undefined
): CredentialConfigurationDefinition | undefined {
  return typeof id === 'string' ? BY_ID.get(id) : undefined;
}

/** Whether a configuration may only be issued through the dedicated admin path. */
export function isReservedCredentialConfiguration(id: string): boolean {
  return BY_ID.get(id)?.subjectKind === 'admin';
}

/** The `credential_configurations_supported` entry for issuer metadata (Final, Appendix A.3). */
export function toCredentialConfigurationMetadata(
  configuration: CredentialConfigurationDefinition,
  options: {
    haip?: boolean;
    /** The tenant's required level when it differs from the configuration's default. */
    requiredKeyStorage?: KeyStorageLevel;
  } = {}
): Record<string, unknown> {
  const isMdoc = configuration.format === 'mso_mdoc';
  return {
    format: isMdoc ? 'mso_mdoc' : 'dc+sd-jwt',
    scope: configuration.scope,
    ...(isMdoc
      ? { doctype: configuration.doctype ?? configuration.vct }
      : { vct: configuration.vct }),
    cryptographic_binding_methods_supported: [isMdoc ? 'cose_key' : 'jwk'],
    credential_signing_alg_values_supported: [isMdoc ? COSE_ALG_ES256 : VCI_SIGNING_ALGORITHM],
    proof_types_supported: {
      jwt: {
        proof_signing_alg_values_supported: [VCI_SIGNING_ALGORITHM],
        // Advertised only where the tenant serves HAIP wallets; the pre-authorized flow of other
        // wallets does not carry a key attestation.
        ...(configuration.haipKeyAttestation && options.haip === true
          ? {
              key_attestations_required: {
                // Every accepted level, strongest first: a wallet whose key is stronger than the
                // minimum must not read its level as refused.
                key_storage: acceptedKeyStorageLevels(
                  options.requiredKeyStorage ?? configuration.haipKeyAttestation.requiredKeyStorage
                ),
              },
            }
          : {}),
      },
    },
    credential_metadata: {
      display: configuration.display,
      claims: configuration.claims,
    },
  };
}

/** The key storage levels at or above `minimum`, strongest first. */
export function acceptedKeyStorageLevels(minimum: KeyStorageLevel): KeyStorageLevel[] {
  const index = KEY_STORAGE_LEVELS.indexOf(minimum);
  return KEY_STORAGE_LEVELS.slice(index).reverse();
}
